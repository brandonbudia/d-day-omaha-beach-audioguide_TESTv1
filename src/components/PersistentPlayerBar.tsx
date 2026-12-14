import React from 'react';
import { LoaderCircle, Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import { audioPlayer } from '../audio/audioStore';
import { useAudioSelector } from '../audio/useAudioSelector';
import { STOPS } from '../data/stops';
import { t, type SupportedLanguage } from '../i18n/translations';
import { visualLabel } from '../i18n/visualLabels';
import { getMediaResource } from '../data/mediaCatalog';
import { experienceText as x } from '../i18n/experienceLabels';
import { getStopLabel } from '../data/stopLabels';

interface PersistentPlayerBarProps {
  onOpenFullPlayer: () => void;
}

const formatTime = (seconds: number) => {
  const safeSeconds = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  return `${Math.floor(safeSeconds / 60).toString().padStart(2, '0')}:${Math.floor(safeSeconds % 60).toString().padStart(2, '0')}`;
};

interface PlaybackTimeProps {
  duration: number;
  language: SupportedLanguage;
}

function MiniPlayerPosition({ duration, language }: PlaybackTimeProps) {
  const currentTime = useAudioSelector((state) => state.currentTime);
  const position = Math.min(duration, Math.max(0, currentTime));
  return (
    <input
      type="range"
      className="museum-mini-player-range"
      min={0}
      max={duration}
      step={0.1}
      value={position}
      onChange={(event) => audioPlayer.seek(Number(event.currentTarget.value))}
      onKeyDown={(event) => {
        const direction = ['ArrowRight', 'ArrowUp'].includes(event.key) ? 1 : ['ArrowLeft', 'ArrowDown'].includes(event.key) ? -1 : 0;
        if (direction) {
          event.preventDefault();
          audioPlayer.seek(Math.max(0, Math.min(duration, audioPlayer.getState().currentTime + direction * 5)));
        }
      }}
      style={{ '--audio-progress': `${position / duration * 100}%` } as React.CSSProperties}
      aria-label={visualLabel(language, 'audioProgress')}
      aria-valuetext={`${formatTime(currentTime)} ${visualLabel(language, 'audioTime')} ${formatTime(duration)}`}
    />
  );
}

function MiniPlayerClock({ duration }: { duration: number }) {
  const seconds = useAudioSelector((state) => Math.floor(state.currentTime));
  return <span>{formatTime(seconds)} / {formatTime(duration)}</span>;
}

export const PersistentPlayerBar: React.FC<PersistentPlayerBarProps> = ({ onOpenFullPlayer }) => {
  const stopId = useAudioSelector((state) => state.currentStopId);
  const language = useAudioSelector((state) => state.language);
  const mediaDuration = useAudioSelector((state) => state.duration);
  const playbackRate = useAudioSelector((state) => state.playbackRate);
  const isPlaying = useAudioSelector((state) => state.isPlaying);
  const isBuffering = useAudioSelector((state) => state.isBuffering);
  const error = useAudioSelector((state) => state.error);
  const errorReason = useAudioSelector((state) => state.errorReason);
  const openLabelId = React.useId();
  const titleId = React.useId();
  const speedId = React.useId();
  const currentStop = STOPS.find((stop) => stop.id === stopId) || STOPS[0];
  const title = getStopLabel(currentStop, language);
  const unavailable = getMediaResource(currentStop.id, language).status === 'unavailable';
  const duration = !unavailable && Number.isFinite(mediaDuration) ? Math.max(0, mediaDuration) : 0;
  const showSpeed = !unavailable && playbackRate !== 1;

  return (
    <aside aria-label={visualLabel(language, 'persistentPlayer')} className="museum-mini-player fixed inset-x-0 z-40">
      {error && !unavailable && <p role="alert" className="museum-mini-player-error">{errorReason === 'network' ? t('audio_error', language) : x('playbackRetry', language)}</p>}
      {isBuffering && <p role="status" className="sr-only">{x('audioLoading', language)}</p>}
      <div className="museum-mini-player-inner">
        {duration > 0 && <MiniPlayerPosition duration={duration} language={language} />}
        <div className="museum-mini-player-row">
          <button type="button" className="museum-mini-player-open" onClick={onOpenFullPlayer} aria-labelledby={`${openLabelId} ${titleId}`} aria-describedby={showSpeed ? speedId : undefined}>
            <span id={openLabelId} className="sr-only" lang={language}>{visualLabel(language, 'openPlayer')}</span>
            <img src={currentStop.imageUrl} alt="" width="44" height="44" />
            <span className="museum-mini-player-copy">
              <span className="museum-mini-player-meta">
                {t('nav_stop', language)} {currentStop.number}
                {unavailable ? <span>{x('readText', language)}</span> : <MiniPlayerClock duration={duration} />}
                {showSpeed && <span className="museum-mini-player-speed"><span id={speedId} className="sr-only">{t('reading_speed_current', language, { speed: playbackRate })}</span><span aria-hidden="true">{playbackRate}×</span></span>}
              </span>
            <strong id={titleId} lang={title.language} title={title.text}>{title.text}</strong>
            </span>
          </button>
          <div className="museum-mini-player-controls">
            <button type="button" onClick={() => audioPlayer.prevStop()} aria-label={currentStop.id === STOPS[0].id ? x('backToAudioStart', language) : visualLabel(language, 'previous')} className="museum-icon-button"><SkipBack size={21} aria-hidden="true" /></button>
            <button type="button" disabled={unavailable} onClick={() => {
              audioPlayer.togglePlayPause();
              if (!isPlaying && !isBuffering) onOpenFullPlayer();
            }} aria-label={t(isPlaying || isBuffering ? 'pause' : 'play', language)} className="museum-mini-player-play">
              {isBuffering ? <LoaderCircle size={23} aria-hidden="true" /> : isPlaying ? <Pause size={23} fill="currentColor" aria-hidden="true" /> : <Play size={23} fill="currentColor" aria-hidden="true" />}
            </button>
            <button type="button" onClick={() => audioPlayer.nextStop()} aria-label={visualLabel(language, 'next')} className="museum-icon-button"><SkipForward size={21} aria-hidden="true" /></button>
          </div>
        </div>
      </div>
    </aside>
  );
};
