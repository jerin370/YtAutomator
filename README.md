# YouTube Prompt-to-Publish Automator

This project now includes a **from-scratch, fully automated pipeline** that:
1. Generates a narration script from your prompt.
2. Generates YouTube title/description/tags and scene prompts.
3. Generates cinematic scene images.
4. Generates AI voiceover.
5. Renders a 1080p MP4 with animated image movement + burned captions.
6. Uploads the final video directly to your YouTube channel.

## Quick Start

### 1) Install dependencies

```bash
npm install
```

### 2) Configure environment variables

Create `.env` with:

```bash
GEMINI_API_KEY=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REFRESH_TOKEN=...

# Optional
GEMINI_VOICE=Kore
YOUTUBE_PRIVACY_STATUS=private
```

## Get Google refresh token (one-time)

Use OAuth Playground with your own OAuth client:
- Scope: `https://www.googleapis.com/auth/youtube.upload`
- Exchange auth code for tokens
- Save refresh token as `GOOGLE_REFRESH_TOKEN`

## Run automation

```bash
npm run automate -- "your video prompt here"
```

Output:
- Final video is saved to `output/video-<timestamp>.mp4`
- Video is uploaded to your YouTube channel automatically
- The script prints the YouTube URL on success

## Notes

- Rendering uses `ffmpeg-static`; no system ffmpeg install required.
- If you want public uploads, set `YOUTUBE_PRIVACY_STATUS=public`.
- Existing Vite UI is still present, but the new pipeline is the recommended production flow.
