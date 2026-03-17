import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import dotenv from 'dotenv';
import ffmpegPath from 'ffmpeg-static';
import { GoogleGenAI, Modality, Type } from '@google/genai';
import { google } from 'googleapis';

dotenv.config();

const REQUIRED_ENV = [
  'GEMINI_API_KEY',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REFRESH_TOKEN',
];

for (const key of REQUIRED_ENV) {
  if (!process.env[key]) {
    throw new Error(`Missing required env var: ${key}`);
  }
}

if (!ffmpegPath) {
  throw new Error('ffmpeg-static could not resolve an ffmpeg binary for this platform.');
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

const voiceName = process.env.GEMINI_VOICE || 'Kore';
const privacyStatus = process.env.YOUTUBE_PRIVACY_STATUS || 'private';

function decodeBase64(base64) {
  return Buffer.from(base64, 'base64');
}

function withWavHeader(pcmBuffer, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);

  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBuffer.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBuffer.length, 40);

  return Buffer.concat([header, pcmBuffer]);
}

async function run(cmd, args, cwd) {
  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Command failed (${code}): ${cmd} ${args.join(' ')}`));
        return;
      }
      resolve();
    });
  });
}

function splitSentences(text) {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((v) => v.trim())
    .filter(Boolean);
}

function toSrtTime(seconds) {
  const ms = Math.max(0, Math.floor(seconds * 1000));
  const hours = Math.floor(ms / 3600000).toString().padStart(2, '0');
  const minutes = Math.floor((ms % 3600000) / 60000).toString().padStart(2, '0');
  const secs = Math.floor((ms % 60000) / 1000).toString().padStart(2, '0');
  const millis = Math.floor(ms % 1000).toString().padStart(3, '0');
  return `${hours}:${minutes}:${secs},${millis}`;
}

async function generateScript(prompt) {
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: `Create a highly engaging YouTube narration script for: "${prompt}". Return only plain narration text, no stage directions, between 450 and 700 words.`,
  });
  return response.text.trim();
}

async function generateMetadata(prompt, narration) {
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: `From this narration, generate YouTube metadata and visual scene prompts. Narration:\n${narration}`,
    config: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING },
          description: { type: Type.STRING },
          tags: { type: Type.ARRAY, items: { type: Type.STRING } },
          imagePrompts: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ['title', 'description', 'tags', 'imagePrompts'],
      },
    },
  });

  const data = JSON.parse(response.text);
  if (!Array.isArray(data.imagePrompts) || data.imagePrompts.length < 6) {
    data.imagePrompts = Array.from({ length: 8 }, (_, idx) => `${prompt} cinematic visual scene ${idx + 1}`);
  }
  return data;
}

async function generateImage(promptText, index, outputDir) {
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash-image',
    contents: [{ role: 'user', parts: [{ text: `${promptText}. 16:9 cinematic, no text overlay.` }] }],
    config: { responseModalities: [Modality.IMAGE] },
  });

  const part = response.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
  if (!part?.inlineData?.data) {
    throw new Error(`No image data returned for image ${index + 1}`);
  }

  const imagePath = path.join(outputDir, `scene-${String(index + 1).padStart(2, '0')}.png`);
  await fs.writeFile(imagePath, decodeBase64(part.inlineData.data));
  return imagePath;
}

async function generateVoiceover(narration, outputDir) {
  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash-preview-tts',
    contents: [{ role: 'user', parts: [{ text: narration }] }],
    config: {
      responseModalities: [Modality.AUDIO],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName },
        },
      },
    },
  });

  const pcm = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
  if (!pcm) throw new Error('No TTS audio returned');

  const wavPath = path.join(outputDir, 'narration.wav');
  await fs.writeFile(wavPath, withWavHeader(decodeBase64(pcm)));
  return wavPath;
}

async function getAudioDuration(wavPath) {
  const ffprobePath = ffmpegPath.replace(/ffmpeg(?:\.exe)?$/, (m) => (m.endsWith('.exe') ? 'ffprobe.exe' : 'ffprobe'));
  return new Promise((resolve, reject) => {
    const child = spawn(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', wavPath]);
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error('ffprobe failed'));
      resolve(Number.parseFloat(out.trim()));
    });
  });
}

async function buildVideo(images, wavPath, narration, outputDir) {
  const duration = await getAudioDuration(wavPath);
  const segmentDuration = duration / images.length;

  const segmentPaths = [];
  for (let i = 0; i < images.length; i++) {
    const segPath = path.join(outputDir, `segment-${String(i + 1).padStart(2, '0')}.mp4`);
    await run(ffmpegPath, [
      '-y', '-loop', '1', '-t', `${segmentDuration}`, '-i', images[i],
      '-vf', `scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,zoompan=z='min(zoom+0.0006,1.08)':d=${Math.ceil(segmentDuration * 30)}:s=1920x1080:fps=30`,
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30',
      segPath,
    ], outputDir);
    segmentPaths.push(segPath);
  }

  const concatFile = path.join(outputDir, 'concat.txt');
  await fs.writeFile(concatFile, segmentPaths.map((seg) => `file '${seg.replace(/'/g, "'\\''")}'`).join('\n'));

  const srtPath = path.join(outputDir, 'captions.srt');
  const sentences = splitSentences(narration);
  const totalChars = Math.max(1, sentences.reduce((acc, s) => acc + s.length, 0));
  let cursor = 0;
  const srt = sentences.map((sentence, idx) => {
    const d = (sentence.length / totalChars) * duration;
    const start = toSrtTime(cursor);
    cursor += d;
    const end = toSrtTime(cursor);
    return `${idx + 1}\n${start} --> ${end}\n${sentence}\n`;
  }).join('\n');
  await fs.writeFile(srtPath, srt);

  const silentVideo = path.join(outputDir, 'video-no-audio.mp4');
  await run(ffmpegPath, ['-y', '-f', 'concat', '-safe', '0', '-i', concatFile, '-c', 'copy', silentVideo], outputDir);

  const finalVideo = path.join(process.cwd(), 'output', `video-${Date.now()}.mp4`);
  await fs.mkdir(path.dirname(finalVideo), { recursive: true });

  await run(ffmpegPath, [
    '-y', '-i', silentVideo, '-i', wavPath,
    '-vf', `subtitles=${srtPath.replace(/:/g, '\\:')}:force_style='FontSize=24,PrimaryColour=&H00FFFFFF&,OutlineColour=&H000000&,BorderStyle=3,Outline=1,Shadow=0,MarginV=45'`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '18',
    '-c:a', 'aac', '-b:a', '192k', '-shortest',
    finalVideo,
  ], outputDir);

  return finalVideo;
}

async function uploadToYouTube(videoPath, metadata) {
  const oauth2Client = new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    'https://developers.google.com/oauthplayground',
  );

  oauth2Client.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
  const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

  const result = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: metadata.title,
        description: metadata.description,
        tags: metadata.tags,
      },
      status: {
        privacyStatus,
      },
    },
    media: {
      body: (await import('node:fs')).createReadStream(videoPath),
    },
  });

  return result.data.id;
}

const prompt = process.argv.slice(2).join(' ').trim();
if (!prompt) {
  throw new Error('Usage: npm run automate -- "Your video topic prompt"');
}

console.log(`\n▶ Starting automation for prompt: ${prompt}\n`);

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-automator-'));

try {
  const narration = await generateScript(prompt);
  const metadata = await generateMetadata(prompt, narration);

  console.log('Generated title:', metadata.title);

  const imagePaths = [];
  for (let i = 0; i < metadata.imagePrompts.length; i++) {
    console.log(`Generating image ${i + 1}/${metadata.imagePrompts.length}...`);
    imagePaths.push(await generateImage(metadata.imagePrompts[i], i, tempDir));
  }

  console.log('Generating voiceover...');
  const wavPath = await generateVoiceover(narration, tempDir);

  console.log('Rendering final video...');
  const videoPath = await buildVideo(imagePaths, wavPath, narration, tempDir);
  console.log(`Video rendered: ${videoPath}`);

  console.log('Uploading to YouTube...');
  const videoId = await uploadToYouTube(videoPath, metadata);
  console.log(`\n✅ Upload complete: https://www.youtube.com/watch?v=${videoId}`);
} finally {
  await fs.rm(tempDir, { recursive: true, force: true });
}
