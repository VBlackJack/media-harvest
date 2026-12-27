[English version](../CHROME_WEB_STORE.md)

# Guide de publication Chrome Web Store (`v1.12.0`)

## Construction du paquet

1. Générer l'archive distribuable et son empreinte SHA-256 :
   ```powershell
   npm run check
   npm test
   npm run test:e2e
   npm run package
   ```
   L'archive est construite à partir des fichiers commités dans `HEAD` (lus par git : fichiers non suivis, modifications non commitées et fins de ligne locales ne changent rien) ; commiter avant d'empaqueter.
2. Importer `dist/media-harvest-v1.12.0.zip` dans le tableau de bord développeur Chrome Web Store (**Package** -> **Upload new package**).

## Fiche du magasin

- **Nom :** Media Harvest
- **Résumé (132 caractères max) :** Détectez, prévisualisez et téléchargez vidéos, flux HLS/DASH sans DRM, palettes SVG, sous-titres, images et audio dans Chrome.
- **Catégorie :** Productivité (ou Outils pour les développeurs)
- **Langues :** Français (`fr`), Anglais (`en`)

### Description détaillée (Français)

Media Harvest est une extension Manifest V3 conçue pour inspecter et enregistrer les ressources média de l'onglet actif sans publicité, sans télémétrie et sans serveur externe :

- **Vidéos et flux :** Détecte les vidéos MP4/WebM et flux HLS (`.m3u8`) ou DASH (`.mpd`) sans DRM en popup ou panneau latéral Chrome, avec choix de résolution/débit, déchiffrement `AES-128`, enregistrement DVR en direct et muxage fMP4/MPEG-TS borné à `512` Mo en document offscreen.
- **Sauvegarde disque directe (>512 Mo) :** Écrit en continu les vidéos HTTP progressives et playlists HLS/DASH (avec transmuxage incrémental MPEG-TS vers MP4) directement sur disque via l'API File System Access.
- **Extraction audio autonome :** Extrait les pistes audio directement dans le navigateur en AAC `.m4a` sans réencodage, Ogg/Opus `.opus` compact via WebCodecs, ou `.wav` PCM 16 bits.
- **Images, SVG et Lightbox Pro :** Inspecte `<img>`, `<picture>`, `srcset`, Shadow DOM ouvert, `<canvas>`, `<svg>` en ligne et sprites `.svg#symbol`. Inclut les filtres d'orientation (`paysage`/`portrait`/`carré`), le redimensionnement maximal (`512` - `3840` px), l'extraction de palette SVG avec recolorisation en direct et conversion `currentColor`, la conversion WebP/AVIF/SVG vers PNG/JPG et l'export groupé `.zip` compressé DEFLATE.
- **GIF animés et packs de stickers :** Exporte vidéos, flux HLS/DASH, GIF et images en GIF89a en boucle (palette adaptative median-cut), stickers WhatsApp WebP animés (`512x512`, `<=500 Ko`) ou stickers Signal APNG (`512x512`, `<=300 Ko`), avec découpe temporelle, cadrage carré/marges et tiroir Pack de stickers multi-onglets exportant en `.zip` ou `.wastickers`.
- **Sous-titres et boutons intégrés :** Capture `.vtt`, `.srt`, `.ttml`, `.ass` et sous-titres HLS avec conversion `.srt` en un clic ; ajoute des boutons désactivables en direct sur X/Twitter, les principales plateformes sociales et GIF (dont Giphy et Tenor sans connexion) et les lecteurs HTML5 génériques avec exclusions par domaine, ainsi que l'enregistrement d'onglet `REC` via `chrome.tabCapture` et une file de téléchargements par lots en arrière-plan.
- **Compagnon local optionnel :** Prend en charge un hôte Native Messaging (`companion/`) pilotant `yt-dlp` et `ffmpeg` installés localement par l'utilisateur.

## Politique de confidentialité et données

- **Zéro télémétrie :** Media Harvest ne collecte, ne stocke et ne transmet aucune statistique, historique de navigation ou donnée utilisateur vers un serveur tiers ou développeur.
- **Stockage strictement local :** Les URL capturées résident en mémoire transitoire (`chrome.storage.session`), les préférences d'interface, l'historique récent et les éléments du pack de stickers dans `chrome.storage.local` et les paramètres dans le profil Chrome Sync de l'utilisateur (`chrome.storage.sync`).
- **Liste des téléchargements du navigateur :** pour afficher le badge "Déjà téléchargé", le popup compare les médias de la page aux `1000` derniers téléchargements terminés du navigateur. La comparaison reste sur l'ordinateur, et la liste n'est ni copiée ni envoyée. Les téléchargements des fenêtres privées ne sont jamais signalés : seuls les numéros des derniers sont gardés, sans adresse ni nom.
- **Cookies (option désactivée par défaut) :** l'extension ne lit elle-même aucun cookie. Quand l'utilisateur active l'option, elle envoie au compagnon local le seul nom du navigateur, puis `yt-dlp` lit tous les cookies de ce navigateur (`--cookies-from-browser`) pour les téléchargements par le compagnon. `yt-dlp` s'exécute sur l'ordinateur de l'utilisateur et n'envoie à un site que ses propres cookies.

## Justification des permissions

| Permission | Justification pour la revue Chrome Web Store |
|---|---|
| `downloads` | Déclenche les téléchargements demandés par l'utilisateur (`chrome.downloads.download`), permet l'annulation, suit chaque téléchargement jusqu'à son issue réelle pour signaler les échecs et nettoyer les URL Blob temporaires, montre un fichier enregistré dans son dossier à la demande, retire l'entrée refusée de la liste après une seconde tentative réussie, lit les derniers téléchargements terminés pour marquer les fichiers déjà enregistrés, et répond à `onDeterminingFilename` pour les seuls téléchargements de l'extension, afin qu'ils gardent leur nom. |
| `webRequest` + `<all_urls>` | Observe passivement les en-têtes média HTTP (`Content-Type`, `Content-Length`) afin de répertorier les flux vidéo, audio, HLS, DASH et sous-titres chargés par l'onglet actif. |
| `activeTab` + `scripting` | Injecte `dom_scanner.js` à la demande sur les cadres de l'onglet actif uniquement lorsque l'utilisateur ouvre l'interface (les scripts déclaratifs `mse_hook.js` / `mse_bridge.js` observent passivement `MediaSource` lorsque la capture MSE est activée). |
| `storage` | Enregistre l'état transitoire par onglet (`session`), les filtres de la popup, l'historique récent et le pack de stickers (`local`) ainsi que les préférences utilisateur (`sync`). |
| `offscreen` | Exécute un document offscreen MV3 isolé (`src/offscreen/offscreen.html`) pour le décodage Web Audio, l'encodage Opus WebCodecs, la conversion Canvas, la création ZIP, `MediaRecorder` et le muxage MP4. |
| `tabCapture` | Enregistre l'audio et la vidéo de l'onglet actif via `chrome.tabCapture.getMediaStreamId` uniquement lorsque l'utilisateur clique sur **Capturer onglet**. |
| `sidePanel` | Permet d'ancrer Media Harvest de manière persistante dans le panneau latéral Chrome à côté de la page consultée. |
| `declarativeNetRequest` | Ajoute des règles de session éphémères contenant `Referer` / `Origin` uniquement le temps d'inspecter ou de télécharger un média sur un CDN protégé, puis les supprime aussitôt. |
| `nativeMessaging` | Pont optionnel vers l'hôte local `com.mediaharvest.companion` (`yt-dlp` + `ffmpeg`) installé par l'utilisateur. La popup (ou le panneau latéral) et la page d'options l'interrogent à chaque ouverture, uniquement pour savoir s'il est installé et quelles versions il annonce. Une URL ne lui est envoyée que sur une demande de téléchargement explicite. |
| Scripts de contenu sur `<all_urls>` | `mse_hook.js` (monde de la page) et `mse_bridge.js` s'exécutent dans tous les cadres de toutes les pages dès le début du document : tant que la capture MSE est activée (par défaut), le script conserve en mémoire de la page une copie des données média sans DRM que le lecteur ajoute à `MediaSource` (les pistes chiffrées ISO BMFF `pssh`/`sinf`/`enc*` et WebM `ContentEncryption` sont ignorées sans copie). `overlay_common.js` avec `site_overlay.js` ajoutent un bouton de téléchargement isolé en `pointer-events` (sans modifier le `position` de l'hôte, et en ignorant les vidéos `0x0` ou protégées par DRM EME) au cadre principal de tous les sites sauf X/Twitter, où `x_overlay.js` s'en charge. |
