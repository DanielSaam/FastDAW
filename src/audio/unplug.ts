// Verbindung zwischen zwei Audio-Knoten lösen, ohne dass ein fehlender Draht die Wiedergabe abbricht.
// Chrome wirft bei disconnect(ziel) einen Fehler, wenn die Verbindung schon weg ist (z. B. weil ein
// Knoten inzwischen ganz abgeklemmt oder ersetzt wurde). Das Ziel "getrennt" ist dann trotzdem
// erreicht; früher lief der Fehler bis in die Statuszeile und brach das Abspielen ab.

/** Trennt from → to; war nichts verbunden, nur ein Hinweis in der Konsole (mit Ort zum Nachsehen). */
export function unplug(from: AudioNode, to: AudioNode, where: string): void {
  try {
    from.disconnect(to);
  } catch (e) {
    console.warn(`Audio: ${where} war schon getrennt`, e);
  }
}
