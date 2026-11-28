import { createHash } from 'node:crypto';
import { getMediaResource } from '../../src/data/mediaCatalog';
import { ENGLISH_STOP_LABELS } from '../../src/data/stopLabels';
import { STOPS } from '../../src/data/stops';
import { LANGUAGES } from '../../src/i18n/translations';

const stations = STOPS.map((stop) => ({
  id: stop.id,
  title: stop.title,
  subtitle: stop.subtitle,
  description: stop.detailDescription,
  sector: stop.sector,
  imageUrl: stop.imageUrl,
  photos: stop.photos,
  englishTitle: ENGLISH_STOP_LABELS[stop.id]?.title ?? '',
  audio: LANGUAGES.map(({ code: language }) => {
    const { status, url, bytes, sha256, durationSeconds } = getMediaResource(stop.id, language);
    return { language, status, url, bytes, sha256, durationSeconds };
  }),
}));

export const editorialCatalog = {
  revision: createHash('sha256').update(JSON.stringify(stations)).digest('hex'),
  stations,
};
