import { useState, useSyncExternalStore } from 'react';
import type { SupportedLanguage } from '../i18n/translations';
import { visitStatistics } from '../statistics/client';

const copy = {
  fr: ['Statistiques facultatives', 'Aidez le musée à comprendre l’usage de l’audioguide. Nous mesurons les consultations, les écoutes et les téléchargements, par langue et état réseau. Les données en attente peuvent rester sept jours sur cet appareil, sans identifiant de visiteur. Vous pouvez retirer votre accord ici et les effacer. Votre choix ne change rien à la visite.', 'Accepter', 'Refuser', 'Retirer mon accord', 'Collecte acceptée', 'Collecte refusée'],
  en: ['Optional statistics', 'Help the museum understand how the audioguide is used. We measure station views, listening and downloads by language and network status. Pending data may stay on this device for seven days without a visitor ID. You can withdraw here and clear the pending data. Your choice does not affect the visit.', 'Accept', 'Decline', 'Withdraw consent', 'Statistics accepted', 'Statistics declined'],
  de: ['Freiwillige Statistik', 'Helfen Sie dem Museum, die Nutzung des Audioguides zu verstehen. Wir messen Stationsaufrufe, Hörzeit und Downloads nach Sprache und Verbindungsstatus. Ungesendete Daten können sieben Tage ohne Besucherkennung gespeichert bleiben. Hier können Sie Ihre Zustimmung widerrufen und diese Daten löschen. Ihre Wahl ändert nichts am Besuch.', 'Akzeptieren', 'Ablehnen', 'Zustimmung widerrufen', 'Statistik akzeptiert', 'Statistik abgelehnt'],
  it: ['Statistiche facoltative', 'Aiutate il museo a capire come viene usata l’audioguida. Misuriamo le visite alle tappe, l’ascolto e i download per lingua e stato della rete. I dati in attesa possono restare sette giorni su questo dispositivo senza identificativo. Qui potete revocare il consenso e cancellarli. La scelta non influisce sulla visita.', 'Accetta', 'Rifiuta', 'Revoca il consenso', 'Statistiche accettate', 'Statistiche rifiutate'],
  pl: ['Dobrowolne statystyki', 'Pomóż muzeum zrozumieć, jak używany jest audioprzewodnik. Zliczamy otwarcia stacji, słuchanie i pobrania według języka i stanu sieci. Dane oczekujące mogą pozostać na urządzeniu przez siedem dni bez identyfikatora zwiedzającego. Tutaj można wycofać zgodę i usunąć te dane. Wybór nie wpływa na zwiedzanie.', 'Akceptuję', 'Odrzucam', 'Wycofaj zgodę', 'Statystyki zaakceptowane', 'Statystyki odrzucone'],
  nl: ['Optionele statistieken', 'Help het museum inzicht te krijgen in het gebruik van de audiogids. We meten geopende stations, luisteren en downloads per taal en netwerkstatus. Gegevens die nog niet zijn verzonden kunnen zeven dagen zonder bezoekers-ID op dit apparaat staan. Hier kunt u uw toestemming intrekken en deze gegevens wissen. Uw keuze heeft geen invloed op het bezoek.', 'Accepteren', 'Weigeren', 'Toestemming intrekken', 'Statistieken geaccepteerd', 'Statistieken geweigerd'],
  es: ['Estadísticas opcionales', 'Ayude al museo a entender el uso de la audioguía. Medimos las consultas, la escucha y las descargas por idioma y estado de la red. Los datos pendientes pueden permanecer siete días en este dispositivo sin identificador de visitante. Aquí puede retirar su consentimiento y borrarlos. Su elección no afecta a la visita.', 'Aceptar', 'Rechazar', 'Retirar el consentimiento', 'Estadísticas aceptadas', 'Estadísticas rechazadas'],
} satisfies Record<SupportedLanguage, readonly string[]>;

export function StatisticsConsent({ language }: { language: SupportedLanguage }) {
  const { available, choice } = useSyncExternalStore(visitStatistics.subscribe, visitStatistics.getSnapshot);
  const [disclosure, setDisclosure] = useState<boolean>();
  if (!available) return null;
  const [title, information, accept, decline, withdraw, accepted, declined] = copy[language];
  const expanded = disclosure ?? choice === undefined;
  return (
    <section className="museum-card museum-statistics-consent">
      <button type="button" className="museum-statistics-disclosure" aria-controls="museum-statistics-choice" aria-expanded={expanded}
        onClick={() => setDisclosure(!expanded)}><span aria-hidden="true">{expanded ? '▾' : '▸'}</span> {title}</button>
      <div id="museum-statistics-choice" hidden={!expanded}>
        <p>{information}</p>
        <p role="status">{choice === undefined ? '' : choice ? accepted : declined}</p>
        <div className="museum-statistics-actions">
          {choice !== true && <button type="button" className="museum-button-secondary" onClick={() => visitStatistics.choose(true)}>{accept}</button>}
          {choice !== false && <button type="button" className="museum-button-secondary" onClick={() => visitStatistics.choose(false)}>{choice ? withdraw : decline}</button>}
        </div>
      </div>
    </section>
  );
}
