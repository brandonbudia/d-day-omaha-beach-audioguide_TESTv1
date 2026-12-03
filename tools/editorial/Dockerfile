FROM node:24-bookworm-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates ffmpeg gosu util-linux \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev --no-audit --no-fund

COPY index.html vite.config.ts tsconfig.json ./
COPY src ./src
COPY public ./public
COPY scripts/offlineShellBuild.ts ./scripts/offlineShellBuild.ts
COPY tools/editorial ./tools/editorial

ENV NODE_ENV=production
ENV DDAY_EDITORIAL_FFMPEG_PATH=/usr/bin/ffmpeg
RUN ffmpeg -hide_banner -loglevel error -f lavfi -i anullsrc=r=44100:cl=mono -t 0.25 -codec:a libmp3lame /tmp/dday-image-check.mp3 \
  && gosu node node --import tsx --input-type=module -e "import {readFile} from 'node:fs/promises'; import {inspectEditorialMp3} from './tools/editorial/audio-duration.ts'; const checked=await inspectEditorialMp3(await readFile('/tmp/dday-image-check.mp3')); if(checked.durationSeconds<0.2 || checked.durationSeconds>0.35) process.exitCode=1;" \
  && rm /tmp/dday-image-check.mp3

EXPOSE 10000
ENTRYPOINT ["/bin/sh", "/app/tools/editorial/start-hosted.sh"]
