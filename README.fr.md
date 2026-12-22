[English version](README.md)

# Media Harvest

Extension Chrome Manifest V3 (`v1.11.2`, avec une [version Firefox expérimentale](#version-firefox-expérimentale)) pour détecter, prévisualiser et télécharger les vidéos, flux HLS (`.m3u8`) et DASH (`.mpd`) sans DRM, sous-titres (WebVTT et SubRip `.srt`), images et fichiers audio de l'onglet actif, en popup ou dans le panneau latéral Chrome.

## Fonctionnalités

- Analyse le DOM de la page (`<video>`, `<audio>`, `<img>`, `<canvas>` non corrompus, `<track>`, vecteurs `<svg>` en ligne avec résolution de symboles `<use>`, extraction de symboles sur sprites `.svg#id` et assainissement/nettoyage XML via `svg_utils.js`, ressources CSS `data:image/svg+xml` / `background-image` / `mask-image`, liens directs, Shadow DOM ouvert, balises OpenGraph/Twitter et JSON-LD `VideoObject`/`AudioObject`/`ImageObject`) sur tous les cadres (`allFrames: true`), avec aperçu vidéo et lecture `<audio>` intégrée.
- Capture les réponses réseau média (`.mp4`, `.webm`, `.m3u8`, `.mpd`, `.vtt`, `.srt`, `.ttml`, `.ass`, audio, images) par onglet via `chrome.webRequest`, propage `Referer`/`Origin` via des règles `declarativeNetRequest` persistées en session pour les CDN protégés, capture en secours les flux MSE (`MediaSource`) via un `MessageChannel` privé avec plafonds mémoire SPA (`enableMseCapture`) et enregistre la vidéo+audio de l'onglet actif via `chrome.tabCapture` (`Capturer onglet` / `Arrêter REC` avec audio en pass-through, spool disque OPFS et badge rouge `REC`).
- Parse les playlists HLS VOD et direct (y compris `#EXT-X-BYTERANGE`, réinitialisation sur `#EXT-X-DISCONTINUITY`, suivi `#EXT-X-MAP` par segment, LL-HLS `#EXT-X-PART`, `#EXT-X-MEDIA:TYPE=SUBTITLES` avec conversion WebVTT vers SRT en un clic, déchiffrement natif Web Crypto `AES-128`, extraction audio autonome dans le navigateur en `.m4a`, Ogg/Opus `.opus` compact via WebCodecs ou `.wav` PCM 16 bits sur flux HLS, DASH, MSE et médias directs HTTP MP4/WebM, et enregistrement DVR HLS/DASH sur spool disque OPFS) ainsi que les manifestes DASH `.mpd` sans DRM (multi-Period et `SegmentBase`) ; réessaie automatiquement les segments avec backoff exponentiel, estime la taille des variantes avec alerte configurable, propose un enregistrement direct sur disque via File System Access (`src/saver/` avec continuité temporelle audio `tfdt` et transmuxage incrémental MPEG-TS vers MP4) pour les vidéos HTTP progressives et les flux de playlist dépassant `512` Mo sans compagnon, permet l'annulation en cours et assemble les segments en document offscreen dans un plafond RAM de `512` Mo (fragments `Uint8Array` sans copie pour l'assemblage fMP4/WebM/ZIP à deux pistes et le transmuxage MPEG-TS/ADTS vers MP4 via `mux-mp4.min.js`).
- Propose une vue galerie grille (`list` / `grid`), une recherche debouncée et une pagination incrémentale par 40 cartes, un onglet `SVG` avec copie du XML (`Copier SVG`) et isolation des symboles de sprites, des filtres rapides par dimension (`>= 100/300/800 px`), orientation (`paysage` / `portrait` / `carré`) et format d'image, une résolution d'export SVG configurable (`256` - `2048` px), un redimensionnement maximal des images (`512` - `3840` px) et une qualité JPG (`50` - `100` %), une visionneuse Lightbox Pro (bascule de fond `Damier` / `Clair` / `Sombre`, navigation clavier `ArrowLeft`/`ArrowRight`, palette SVG avec recolorisation en direct, `currentColor` et réinitialisation, copie SVG/URL et téléchargement), une conversion raster à la volée en un clic et par lot (`WebP` / `AVIF` / `SVG` -> `PNG` ou `JPG`), une sélection multiple avec export `.zip` DEFLATE sélectif (noms d'origine ou séquentiels complétés par des zéros), une file de lots en arrière-plan qui continue quand la fenêtre est fermée (jusqu'à 500 fichiers par lot, le reste reste sélectionné), un tiroir d'historique récent avec l'état réel de chaque téléchargement et Afficher dans le dossier, la persistance des réglages UI et le panneau latéral Chrome. Les cartes sont compactes, avec les actions secondaires derrière un bouton `Plus` ; les filtres de catégorie vides sont masqués, et les actions de sélection n'apparaissent qu'une fois un élément sélectionné.
- Convertit vidéos, flux HLS/DASH, captures MSE (`MediaSource`), GIFs/WebP animés et images statiques en **GIF89a** (palette adaptative median-cut avec trame Bayer 2x2), **stickers animés WhatsApp** (`512x512` WebP <= 500 Ko + icône `96x96`) et **stickers animés Signal** (`512x512` avec marge 16 px APNG <= 300 Ko, <= 3 s) directement dans le navigateur ou via le compagnon `ffmpeg`, avec découpe début/durée par clip, cadrage `contain` ou `cover` carré, actions rapides sur cartes/overlays et un tiroir **Pack Stickers & GIF** multi-onglets exportant en `.wastickers` natif ou `.zip`. Une capture MSE est convertie depuis le début de son tampon capturé, piste vidéo seule, coupée à la durée du preset ; une capture sans piste vidéo décodable affiche "Export animé indisponible", une capture chiffrée le message DRM. Dans la fenêtre, le bouton GIF et le pack acceptent aussi les captures vidéo MSE ; un pack convertit chaque élément MSE dans le navigateur à partir de ce que son onglet contient au moment de l'export, cet onglet doit donc rester ouvert.
- Ajoute des boutons de téléchargement intégrés avec menu rapide qualité/audio/presets animés accessible au clavier (`overlay_common.js`) directement sur X/Twitter (`x.com` / `twitter.com`), les plateformes vidéo et GIF sociales (`youtube.com`, `instagram.com`, `tiktok.com`, `reddit.com`, `facebook.com`, `bsky.app`, `vimeo.com`, `dailymotion.com`, `twitch.tv`, `linkedin.com`, `giphy.com`, `tenor.com`) et tout lecteur HTML5 générique (`enableGenericVideoOverlay`), activables en direct avec exclusion par domaine (`disabledOverlayHosts`). Un bouton enregistre la vidéo que vous regardez (celle en lecture, sinon la plus visible), signale le téléchargement comme démarré, puis son issue réelle.
- Suit chaque téléchargement du navigateur jusqu'à son issue réelle : la carte de la fenêtre (barre de progression et état final), le bouton de la page et l'historique signalent un refus, une connexion perdue ou une erreur disque au lieu d'un succès. Sous Chromium, un fichier que le site refuse (protection contre les liens directs) est récupéré une fois de plus par l'extension avec le `Referer` de la page et enregistré depuis la mémoire (plafond de `512` Mo, deux à la fois) ; pas pour les fenêtres privées, "Enregistrer sous" ni Firefox, et seulement quand l'adresse de la page est connue.
- Inclut un compagnon optionnel Windows/Linux/macOS Native Messaging (`companion/` pilotant `yt-dlp` et `ffmpeg`) avec progression en direct, annulation temps réel avec arrêt de l'arbre de processus, délai d'inactivité réinitialisé à chaque ligne de sortie (plafond absolu de 12 heures) et transmission optionnelle des cookies Chrome/Edge (`enableCompanionCookies`) pour les vidéos lourdes (`>512` Mo) ou flux complexes.
- Range les téléchargements dans un sous-dossier optionnel de Téléchargements par type de média (vidéos et flux, images, audio, GIF et stickers, sous-titres), réglé dans les options.
- Inclut une page d'options (`chrome.storage.sync`) et une interface localisée en français et en anglais (`_locales/fr`, `_locales/en`).

## Paramètres (`src/options/`)

La page comporte quatre sections (Téléchargements, Images et audio, Flux et capture, Boutons sur les pages web), avec Enregistrer et Réinitialiser toujours visibles. Ouvrir les paramètres via l'icône engrenage dans la popup ou depuis Chrome (Détails de l'extension -> Options de l'extension) :

| Paramètre | Défaut | Bornes / Valeurs | Description |
|---|---|---|---|
| Qualité par défaut | `best` | `best`, `lowest` | Variante présélectionnée à l'inspection des flux HLS/DASH |
| Modèle de nommage | `default` | `default`, `host_stem`, `date_stem`, `host_folder`, `date_folder` | Format des noms (`{name}.{ext}`, `{host}_{name}.{ext}`, `{YYYY-MM-DD}_{name}.{ext}`, `{host}/{name}.{ext}`, `{YYYY-MM-DD}/{name}.{ext}`) |
| Taille minimale d'image | `64` px | `0` - `2000` px | Ignore les petites icônes DOM et pixels de suivi |
| Téléchargements parallèles | `4` | `1` - `8` | Concurrence maximale du pool de téléchargement dans `offscreen.js` |
| Seuil d'alerte flux volumineux | `250` Mo | `0` - `512` Mo | Affiche un badge d'alerte au-dessus du seuil (`0` désactive) ; les flux `>512` Mo proposent l'écriture directe sur disque (`src/saver/`) |
| Qualité de conversion JPG | `90` % | `50` - `100` % | Qualité de compression utilisée lors de la conversion raster ou SVG vers `.jpg` |
| Redimensionnement max image | `0` (Original) | `0`, `512`, `1024`, `1920`, `2560`, `3840` px | Réduit les images dépassant cette largeur maximale à l'export (`0` conserve la taille d'origine) |
| Format d'export audio | `m4a` | `m4a`, `opus`, `wav` | Conteneur cible pour l'extraction audio autonome (AAC `.m4a`, Ogg/Opus WebCodecs `.opus` ou `.wav` PCM 16 bits) |
| Débit Capturer onglet | `5` Mbps | `1` - `16` Mbps | Débit vidéo cible pour les enregistrements `chrome.tabCapture` |
| Bouton sur X / Twitter | Activé | `true` / `false` | Active ou retire en direct le bouton de téléchargement sur `x.com` / `twitter.com` |
| Bouton sur les réseaux sociaux | Activé | `true` / `false` | Active ou retire en direct le bouton flottant sur Instagram, TikTok, Reddit, YouTube, Facebook, Bluesky, Vimeo, Dailymotion, Twitch, LinkedIn, Giphy et Tenor |
| Bouton sur les autres sites | Activé | `true` / `false` | Active ou retire en direct le bouton flottant sur tout lecteur vidéo HTML5 générique (`>= 220x140` px) |
| Capture MSE (`MediaSource`) | Activé | `true` / `false` | Capture en secours les flux `MediaSource` en MP4/WebM sans DRM (plafond `150` Mo) |
| Cookies Chrome pour le compagnon | Désactivé | `true` / `false` | Transmet `--cookies-from-browser chrome` au compagnon local `yt-dlp` pour les pages nécessitant une session |
| Boîte Enregistrer sous | Désactivé | `true` / `false` | Demande où enregistrer chaque téléchargement individuel |
| Dossier par défaut par type de média | Vide (5 champs) | Sous-dossier de Téléchargements, max `3` niveaux et `64` caractères (ex. `Media/Videos`) | Dossiers optionnels pour Vidéos et flux, Images, Audio, GIF et stickers, et Sous-titres. Vide : les fichiers restent dans Téléchargements. Les chemins absolus (`C:\...`, `/...`, `~`), `..`, les noms réservés Windows et les caractères invalides sont refusés avec une erreur dans les options. Se combine avec le modèle de nommage (modèle hôte-dossier : `Téléchargements/Videos/example.com/clip.mp4`). Le dossier suit le résultat final (une vidéo exportée en GIF va dans le dossier GIF, l'audio extrait d'une vidéo va dans Audio). Un lot ZIP va dans un dossier de type seulement si tous ses fichiers sont du même type ; un lot mixte va à la racine de Téléchargements. Si le navigateur refuse le dossier, le téléchargement est relancé sans lui. Non concernés : l'enregistrement direct sur disque des flux `>512` Mo (sélecteur de fichiers système ; quand un dossier vidéo est défini, il s'ouvre dans Téléchargements et retient le dernier dossier, sinon son comportement est inchangé) et le compagnon `yt-dlp` (écrit toujours dans `MediaHarvest` du dossier Téléchargements du système) |
| Domaines exclus des boutons intégrés | `[]` | Domaines séparés par virgule (max `100`) | Désactive les boutons intégrés sur les domaines listés et leurs sous-domaines |

## Compagnon local optionnel (`companion/`)

Pour les vidéos dépassant la limite mémoire navigateur (`512` Mo) ou les formats complexes, il est possible d'installer l'hôte Chrome Native Messaging pilotant `yt-dlp` et `ffmpeg` (nécessite Python 3 et `yt-dlp` dans le PATH) :

- **Windows (PowerShell) :**
  ```powershell
  powershell -ExecutionPolicy Bypass -File .\companion\install_companion.ps1 -ExtensionId <ID_DE_L_EXTENSION>
  ```
- **Linux / macOS (Bash) :**
  ```bash
  bash ./companion/install_companion.sh <ID_DE_L_EXTENSION>
  ```

L'argument d'identifiant de l'extension est facultatif : sans lui, seul l'enregistrement Firefox est installé (Chrome et Edge ont besoin de l'identifiant).

Le bouton **Tester la connexion** dans les Options vérifie que l'hôte répond. Les téléchargements compagnon sont enregistrés dans un dossier `MediaHarvest` du dossier Téléchargements du système (dossier connu Windows, `user-dirs.dirs` XDG sous Linux, `~/Downloads` sinon). Un dossier de téléchargement personnalisé dans le navigateur n'est pas détecté. Un fichier existant n'est jamais remplacé : un deuxième fichier de même nom est enregistré sous `nom_1`.

**Mettre à jour le compagnon :** les fichiers de `companion/` ne font pas partie du paquet de l'extension : après une mise à jour de l'extension, il faut les mettre à jour depuis le dépôt. **Tester la connexion** dans les Options compare la version de l'hôte installé avec l'extension : en dessous de `1.2.0`, les téléchargements compagnon sont bloqués avec une erreur "compagnon trop ancien" ; en dessous de `1.4.0`, seul un avertissement s'affiche et les téléchargements continuent de fonctionner, mais deux vidéos de même nom peuvent ne donner qu'un seul fichier.

- **Windows :** remplacer les fichiers du dossier `companion/` depuis lequel vous avez installé, ou relancer `powershell -ExecutionPolicy Bypass -File .\companion\install_companion.ps1 -ExtensionId <ID_DE_L_EXTENSION>` depuis le nouveau dossier.
- **Linux / macOS :** remplacer les fichiers, puis relancer `bash ./companion/install_companion.sh <ID_DE_L_EXTENSION>`.

## Raccourcis et contrôles

- `Alt+Shift+M` (ou `Option+Shift+M` sous macOS) : ouvre instantanément le popup Media Harvest depuis n'importe où dans Chrome.
- Bouton Panneau latéral Chrome (en-tête) : détache la liste des médias dans la barre latérale persistante de Chrome. Le bouton est masqué dans le panneau latéral lui-même.
- Dans l'en-tête de la fenêtre et dans les filtres de catégorie, `Tab` s'arrête une fois par rangée ; `ArrowLeft`/`ArrowRight`, `Home` et `End` se déplacent à l'intérieur.

## Limites et garde-fous

- **DRM / Chiffrement :** Les flux HLS chiffrés en `AES-128` (`METHOD=AES-128`) sont déchiffrés nativement en mémoire via Web Crypto, tandis que les flux DRM (`SAMPLE-AES` / `#EXT-X-SESSION-KEY` et DASH `ContentProtection`) sont détectés et refusés explicitement.
- **Flux directs (Live) :** Les diffusions HLS en direct et DASH dynamiques (`type="dynamic"`) peuvent être capturées en mode DVR (`Enregistrer` / `Arrêter & sauver` ; les segments sont écrits sur disque à leur arrivée) avec indicateur `REC` sur l'icône d'extension. Le plafond d'un enregistrement live est de `512` Mo, y compris sur un tampon disque, et la fenêtre affiche le plafond appliqué. Si le fichier assemblé ne peut tenir qu'en mémoire et que l'enregistrement dépasse `512` Mo, l'enregistrement brut est sauvegardé à la place. Une capture d'onglet sur disque est bornée à `80 %` du stockage accordé par le navigateur, divisé par le nombre de captures actives ; ce stockage dérive de la taille du disque, donc cette borne ne garantit pas que le fichier tienne.
- **Plafond mémoire :** L'assemblage en mémoire dans le document offscreen est plafonné à `512` Mo (`LIMITS.MAX_HLS_BUFFER_BYTES`) afin de préserver la stabilité du navigateur.
- **Segment live qui échoue :** un segment live qui échoue sans cesse n'est pas ignoré : après `LIVE_RECORD_MAX_FAILED_POLLS` interrogations échouées consécutives, l'enregistrement s'arrête, la partie déjà enregistrée est sauvegardée et la fenêtre en indique la raison.
- **Détectabilité du hook MSE :** le hook MSE marque la fenêtre de la page avec `__mediaHarvestMseHookInstalled` pour qu'une réinjection après un rechargement du module n'enveloppe pas `MediaSource` deux fois ; ce marqueur, comme les méthodes enveloppées, rend l'extension détectable par la page.
- **Limites connues :** le DASH live n'enregistre que la période la plus récente et s'arrête en gardant l'enregistrement quand une nouvelle période commence (sans `Period@id` ni `Period@start`, dès qu'une seconde période apparaît) ; les exports WAV sont refusés quand l'audio décodé dépasserait 1 Gio en mémoire (environ 46 minutes en 48 kHz stéréo) ; la fenêtre de découpe n'est pas appliquée au fMP4 ; le Referer de la page n'est pas encore étendu aux autres hôtes (hôtes de segments et de CDN) pour l'enregistreur sur disque et pour les téléchargements directs (la règle des téléchargements directs est elle-même ancrée sur l'URL de téléchargement et limitée à son hôte, et sous Chromium elle n'atteint pas le téléchargement fait par le navigateur) ; un enregistrement HLS live démarré alors que la playlist est vide échoue : le relancer ; les temps de décodage ne sont recalés entre périodes que pour le fMP4 (téléchargement standard, dès que les pistes muxées couvrent plus d'une période), et par l'enregistreur sur disque pour les manifestes statiques, pas pour les périodes WebM ou TS ni pour les manifestes live (dynamiques) ou les enregistrements live ; dans l'enregistreur sur disque, si une piste d'un téléchargement vidéo + audio cesse d'être recalée, les fragments que l'autre piste a déjà écrits (pour cette période et parfois les suivantes) restent décalés, si bien que la vidéo et l'audio peuvent être désynchronisés sur cet intervalle ; les enregistrements live s'arrêtent à 512 Mo, y compris sur un tampon disque : l'estimation de stockage du navigateur ne reflète pas l'espace disque libre, et une écriture qui échoue sur un disque plein ferait perdre l'enregistrement ; la file de lots vit en mémoire : les éléments pas encore démarrés sont perdus si le navigateur arrête le worker d'arrière-plan ; la seconde tentative d'un fichier refusé garde tout le fichier en mémoire.

## Permissions

- `downloads` - Déclenche et suit les téléchargements (`chrome.downloads.download` / `.cancel` / `.onChanged` / `.search`) et montre un fichier téléchargé dans son dossier (`.show`).
- `webRequest` + `<all_urls>` - Lit les en-têtes média (`Content-Type`, `Content-Length`, `Content-Range`) et les navigations principales par onglet.
- `activeTab` + `scripting` - Analyse le DOM média à la demande lors de l'ouverture de la popup.
- `storage` - Stocke l'état transitoire d'onglet dans `chrome.storage.session`, le dernier filtre/tri dans `chrome.storage.local` et les préférences utilisateur dans `chrome.storage.sync`.
- `offscreen` - Exécute le téléchargement des segments, la capture d'onglet MediaRecorder et le muxage MP4 dans un document offscreen MV3 isolé avec révocation des URL Blob.
- `tabCapture` - Autorise l'enregistrement vidéo+audio de l'onglet actif à la demande (`chrome.tabCapture.getMediaStreamId`) via le bouton **Capturer onglet**.
- `sidePanel` - Permet d'ouvrir la liste capturée dans le panneau latéral Chrome pour la garder visible pendant la navigation.
- `declarativeNetRequest` - Applique temporairement les en-têtes `Referer` / `Origin` en session pour inspecter ou télécharger des médias sur CDN protégés.
- `nativeMessaging` - Communique avec le compagnon local optionnel `com.mediaharvest.companion` (`yt-dlp` + `ffmpeg`) lorsqu'il est installé.

## Architecture et documentation

- Architecture détaillée et contrats de messages : [docs/fr/ARCHITECTURE.md](docs/fr/ARCHITECTURE.md) ([EN](docs/ARCHITECTURE.md))
- Guide Chrome Web Store et confidentialité : [docs/fr/CHROME_WEB_STORE.md](docs/fr/CHROME_WEB_STORE.md) ([EN](docs/CHROME_WEB_STORE.md))
- Journal des modifications (EN) : [CHANGELOG.md](CHANGELOG.md)
- Vue des répertoires :
  - `src/config/constants.js` - Constantes partagées, extensions/MIME, seuils, clés de stockage, réglages par défaut et types de messages.
  - `src/shared/` - Modules ES purs (`media_classifier.js`, `fetch_utils.js`, `hls_parser.js`, `hls_crypto.js`, `dash_parser.js`, `stream_planner.js`, `stream_selector.js`, `fmp4_muxer.js`, `webm_muxer.js`, `mixed_mse_muxer.js`, `mse_animated_source.js`, `adts_transmuxer.js`, `ts_transmuxer.js`, `wav_encoder.js`, `mp4_duration.js`, `ogg_opus_muxer.js`, `animated_encoders.js`, `subtitle_utils.js`, `svg_utils.js`, `zip_builder.js`, `preview_matcher.js`, `settings.js`, `i18n.js`).
  - `src/background/` - Capture réseau, état de session, badge, règles DNR persistées (`dnr_manager.js`), client compagnon (`companion_client.js`), historique (`download_history.js`), suivi des téléchargements jusqu'à leur issue réelle (`download_tracker.js`), panier pack stickers multi-onglets (`sticker_pack_store.js`), file de lots résiliente (`batch_queue.js`), cycle de vie offscreen, annulation, transfert au module d'écriture directe et téléchargements.
  - `src/offscreen/` - Document offscreen (`offscreen.js`), spool disque OPFS (`opfs_spool.js`), capture d'onglet (`tab_capture.js`), transcodeur Web Audio/Opus (`audio_transcoder.js`), convertisseur image/SVG (`image_processor.js`) et convertisseur animé GIF/WebP/APNG (`animated_processor.js`).
  - `src/saver/` - Page dédiée d'écriture continue sur disque via File System Access (`stream_saver.html`, `stream_saver.js`) pour les flux progressifs et playlists de plus de `512` Mo.
  - `src/content/` - Scanner DOM à la demande (`dom_scanner.js`), pont MSE privé par `MessageChannel` (`mse_hook.js`, `mse_bridge.js`), base commune d'overlays (`overlay_common.js`, `overlay_common.css`) et boutons intégrés (`x_overlay.js`, `site_overlay.js`).
  - `src/popup/` - Interface popup modulaire (`popup.js`, `media_card.js`, `lightbox_controller.js`, `history_controller.js`, `pack_controller.js`, `preview_player.js`, `batch_runner.js`, `download_outcome.js`, `popup_helpers.js`) avec aperçu vidéo, Lightbox Pro, tiroir Pack Stickers & GIF multi-onglets, recherche debouncée et pagination par 40 cartes, file d'inspection bornée avec réessai, sélection qualité/audio/sous-titres (VTT/SRT), action disque >512 Mo, export ZIP, annulation et suivi de progression.
  - `src/options/` - Page de paramètres synchronisés (`options.html`, `options.css`, `options.js`).

## Installation dans Chrome

Nécessite Chrome `116` ou plus récent.

1. Ouvrir `chrome://extensions` dans Chrome.
2. Activer le **Mode développeur** en haut à droite.
3. Cliquer sur **Charger l'extension non empaquetée** et sélectionner ce dossier.
4. Ouvrir une page ou un post (par exemple sur X), lancer ou recharger la vidéo, puis cliquer sur l'icône Media Harvest ou le bouton du post.

## Version Firefox (expérimentale)

L'archive Firefox (`media-harvest-v<version>-firefox.zip`, Firefox `128` ou plus récent) est publiée avec chaque version. Firefox ne fournit pas l'API `offscreen` : la version Firefox exécute donc le travail que Chrome confie à son document hors écran (assemblage des flux, enregistrement en direct, export MSE, conversions, export audio, exports animés, packs et ZIP) dans sa page d'arrière-plan (`src/background/background.html`), qui dispose d'un DOM. Elle reste **expérimentale** : l'archive n'est pas signée par Mozilla. La CI exécute le test de bout en bout Firefox sans interface (`npm run test:e2e:firefox -- --strict`) à côté de celui de Chromium, sur un Firefox `161.0.1` épinglé, téléchargé depuis l'archive officielle de Mozilla et vérifié par son SHA-256, avec le `libavcodec` d'Ubuntu installé pour que Firefox décode le H.264 (voir [Tests sous Firefox](docs/fr/FIREFOX_TESTING.md)).

- **Fonctionne dans le navigateur sous Firefox :** détection et aperçu des médias, téléchargements directs, téléchargement des flux HLS/DASH et enregistrement en direct, captures MSE (MediaSource), vidéos à piste audio séparée, pistes de sous-titres HLS (VTT/SRT), conversion et redimensionnement d'images (PNG/JPG, symboles SVG), export audio (`.m4a`, `.wav`, et `.opus` là où WebCodecs `AudioEncoder` existe, `.wav` sinon), exports GIF/WebP/APNG et stickers, exports Pack Stickers & GIF et ZIP par lot, historique, réglages et compagnon local optionnel. Mettre un téléchargement en pause n'est pas traité comme une annulation, et un téléchargement assemblé en pause peut reprendre.
- **Indisponible sous Firefox (pas d'API dans le navigateur) :** **Capturer onglet** (pas de `tabCapture` : la fenêtre affiche un message traduit "capture d'onglet indisponible"), le panneau latéral (bouton masqué) et l'écriture directe sur disque (`>512` Mo, pas de `showSaveFilePicker` : le bouton est masqué, les téléchargements classiques gardent le plafond de `512` Mo et le compagnon prend toujours en charge les flux plus lourds). Un fichier que le site refuse n'a pas de seconde tentative.
- **Durée de vie de l'arrière-plan :** Firefox décharge une page d'arrière-plan inactive au bout d'environ `30` s. Pendant une construction, et jusqu'à la fin de son téléchargement, l'extension appelle toutes les `20` s une API d'extension peu coûteuse pour que Firefox garde la page chargée (chaque appel remet à zéro le délai d'inactivité depuis Firefox `121`).
- **Installation (temporaire) :** ouvrir `about:debugging#/runtime/this-firefox`, cliquer sur **Charger un module complémentaire temporaire...** et sélectionner l'archive Firefox. L'archive n'est pas signée par Mozilla : le module est retiré au redémarrage de Firefox.
- **Accès aux sites :** une installation signée affiche les permissions d'hôte dans la demande d'installation depuis Firefox `127`. Un module temporaire n'en recevait aucune sous Firefox `147` mais les avait déjà sous Firefox `161` (les deux mesurés dans l'exécution sans interface), et l'utilisateur peut les retirer à tout moment. Sans elles, les scripts de contenu (boutons intégrés, capture MSE) ne s'exécutent pas et les téléchargements de médias d'une autre origine échouent : la fenêtre affiche donc un bandeau d'avertissement avec un bouton **Autoriser l'accès**. Cliquer dessus et accepter l'invite de Firefox. Firefox ferme la fenêtre à l'ouverture de l'invite : rouvrir Media Harvest (la vérification s'exécute à chaque ouverture, et le bandeau a disparu), puis recharger la page, car les médias chargés avant l'autorisation ne sont pas capturés. Autoriser un seul site ("Toujours autoriser sur ...") laisse le bandeau affiché jusqu'à l'autorisation de l'accès à tous les sites. Solution de repli si le bouton échoue : ouvrir `about:addons`, sélectionner Media Harvest, **Permissions**, et autoriser l'accès à tous les sites. Sous Chrome, la permission est accordée à l'installation : le bandeau n'apparaît que si l'accès aux sites a été retiré (par exemple "au clic" dans le menu d'accès aux sites de Chrome).

## Tests, intégration continue et distribution

Aucune dépendance npm externe n'est nécessaire : la vérification syntaxique, l'empaquetage déterministe des fichiers commités (`HEAD`, Chromium et Firefox MV3) et la suite de tests reposent uniquement sur `node --check`, `node:test` et `node:assert/strict` (la suite de tests dans `tests/`, exécutée en CI sous Node 22 via `.github/workflows/ci.yml` avec publication automatique sur tag via `.github/workflows/release.yml`), ainsi qu'un test E2E MV3 sous Chromium/Edge headless (`npm run test:e2e`) et un test E2E Firefox sans interface (`npm run test:e2e:firefox`). La CI exécute les deux en mode strict, celui de Firefox dans son propre job `e2e-firefox`, sur un Firefox `161.0.1` épinglé (archive officielle de Mozilla, SHA-256 vérifié) avec `libavcodec` pour le H.264. Le test Chromium ouvre aussi la vraie popup de l'extension (`chrome.action.openPopup()`) et clique, sur la carte d'une capture MSE, le bouton GIF, puis **+ Pack** et l'export du pack ; le test Firefox ne peut pas ouvrir la popup de la barre d'outils ; il construit donc les messages GIF et **+ Pack** avec le code de la popup, puis exporte le pack enregistré par message :

```powershell
npm run check
npm test
npm run test:e2e
npm run test:e2e:firefox
npm run test:coverage
npm run package
npm run package:firefox
```
