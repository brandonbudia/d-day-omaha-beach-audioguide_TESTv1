import type { SupportedLanguage } from '../i18n/translations';
import { visualLabel } from '../i18n/visualLabels';
import { museumSettings, museumText } from '../data/museumContent';

const fields = ['closure', 'announcement', 'hours', 'address', 'contact', 'practical', 'instructions', 'legal', 'privacy', 'website', 'other'] as const;
const labels = {
  fr: ['Fermeture exceptionnelle', 'Annonce', 'Horaires', 'Adresse', 'Coordonnées', 'Informations pratiques', 'Consignes de visite', 'Mentions légales', 'Confidentialité', 'Site officiel', 'Autre réseau social'],
  en: ['Exceptional closure', 'Announcement', 'Opening hours', 'Address', 'Contact', 'Visitor information', 'Visitor guidelines', 'Legal notice', 'Privacy', 'Official website', 'Other social network'],
  de: ['Außerplanmäßige Schließung', 'Mitteilung', 'Öffnungszeiten', 'Adresse', 'Kontakt', 'Praktische Informationen', 'Besuchshinweise', 'Impressum', 'Datenschutz', 'Offizielle Website', 'Weiteres soziales Netzwerk'],
  it: ['Chiusura straordinaria', 'Avviso', 'Orari', 'Indirizzo', 'Contatti', 'Informazioni pratiche', 'Regole di visita', 'Note legali', 'Privacy', 'Sito ufficiale', 'Altro social network'],
  pl: ['Wyjątkowe zamknięcie', 'Ogłoszenie', 'Godziny otwarcia', 'Adres', 'Kontakt', 'Informacje praktyczne', 'Zasady zwiedzania', 'Informacje prawne', 'Prywatność', 'Oficjalna strona', 'Inny serwis społecznościowy'],
  nl: ['Uitzonderlijke sluiting', 'Mededeling', 'Openingstijden', 'Adres', 'Contact', 'Praktische informatie', 'Bezoekregels', 'Juridische informatie', 'Privacy', 'Officiële website', 'Ander sociaal netwerk'],
  es: ['Cierre excepcional', 'Aviso', 'Horarios', 'Dirección', 'Contacto', 'Información práctica', 'Normas de visita', 'Aviso legal', 'Privacidad', 'Sitio web oficial', 'Otra red social'],
} satisfies Record<SupportedLanguage, readonly string[]>;
const label = (language: SupportedLanguage, field: typeof fields[number]) => labels[language][fields.indexOf(field)];

export function MuseumNotices({ language }: { language: SupportedLanguage }) {
  const content = museumText(language);
  return (['closure', 'announcement'] as const).map((field) => content[field] && (
    <aside key={field} className="museum-card museum-editorial-notice museum-editorial-secondary" aria-label={label(language, field)}>
      <strong>{label(language, field)}</strong>
      <p>{content[field]}</p>
    </aside>
  ));
}

export function MuseumInformation({ language }: { language: SupportedLanguage }) {
  const content = museumText(language);
  const details = (['hours', 'address', 'contact', 'practical', 'instructions'] as const).filter((field) => content[field]);
  const links = (['website', 'facebook', 'instagram', 'other'] as const)
    .map((key) => ({ key, href: museumSettings.links?.[key] })).filter(({ href }) => href);
  const photo = museumSettings.media?.presentation;
  if (!details.length && !links.length && !photo) return null;
  return (
    <section className="museum-card museum-editorial-info" aria-labelledby="museum-visit-details">
      <h2 id="museum-visit-details">{visualLabel(language, 'visitInfo')}</h2>
      {photo && <img className="museum-editorial-photo" src={photo.url} alt={content.presentationAlt ?? ''} width="800" height="450" loading="lazy" decoding="async" />}
      {details.length > 0 && <dl className="museum-editorial-details">
        {details.map((field) => (
          <div key={field}><dt>{label(language, field)}</dt><dd>{content[field]}</dd></div>
        ))}
      </dl>}
      {links.length > 0 && <ul className="museum-editorial-links">
        {links.map(({ key, href }) => (
          <li key={key}><a href={href} referrerPolicy="no-referrer">{key === 'facebook' ? 'Facebook' : key === 'instagram' ? 'Instagram' : label(language, key)}</a></li>
        ))}
      </ul>}
    </section>
  );
}

export function MuseumFooter({ language }: { language: SupportedLanguage }) {
  const content = museumText(language);
  const { footer, hero, logo, presentation } = museumSettings.media ?? {};
  const credits = [...new Set([logo?.credit, hero?.credit, presentation?.credit, footer?.credit].filter(Boolean))];
  if (!content.footer && !content.legal && !content.privacy && !credits.length) return null;
  return (
    <footer className="museum-card museum-editorial-footer">
      {footer && <img src={footer.url} alt={content.footerAlt ?? ''} width="320" height="120" loading="lazy" decoding="async" />}
      {content.footer && <p>{content.footer}</p>}
      {(['legal', 'privacy'] as const).map((field) => content[field] && (
        <details key={field}>
          <summary>{label(language, field)}</summary>
          <p>{content[field]}</p>
        </details>
      ))}
      {credits.length > 0 && <small>{credits.join(' · ')}</small>}
    </footer>
  );
}
