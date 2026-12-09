[English version](../FIREFOX_TESTING.md)

# Media Harvest - Tests sous Firefox

La version Firefox exécute le travail hors écran dans sa page d'arrière-plan (voir la section du README "Version Firefox (expérimentale)"). Une exécution automatisée sans interface couvre chaque parcours fonctionnel ; une courte liste de contrôle manuelle reste pour ce qu'une exécution sans interface ne peut pas juger (sites réels, lecture, interface de la fenêtre).

## Exécution automatisée

`npm run test:e2e:firefox` (`scripts/e2e_firefox.mjs`, cas dans `scripts/e2e/firefox_flows.mjs`, parcours partagés dans `scripts/e2e/flows.mjs`) empaquette l'archive Firefox à partir des fichiers commités (`HEAD`, comme tout empaquetage) dans un dossier temporaire, il faut donc commiter avant de le lancer. Le script lance Firefox sans interface avec un profil jetable, installe l'archive comme module temporaire via WebDriver BiDi (`webExtension.install`, Firefox `138` ou plus récent) et pilote l'arrière-plan par des messages d'exécution envoyés depuis une page de l'extension. Chaque cas de téléchargement vérifie le fichier que Firefox a écrit dans le dossier de téléchargement temporaire, pas seulement la réponse ; les cas de capture d'onglet et d'accès aux sites vérifient le résultat de l'API. L'exécution compte `23` cas et a duré `84` s en local sous Windows avec Firefox `161.0.1`.

| Cas | Chemin exercé | Sortie vérifiée |
|---|---|---|
| Conversion d'image PNG -> JPG | `OFFSCREEN_CONVERT_IMAGE` (canvas) | `.jpg` non vide |
| Piste de sous-titres HLS -> SRT, construction d'environ `60` s | `OFFSCREEN_BUILD_SUBTITLE_BLOB`, maintien en vie de la page d'événements | `.srt` non vide |
| Export audio -> WAV | `OFFSCREEN_DECODE_WAV` (Web Audio) | `.wav` non vide |
| GIF animé depuis un PNG | `OFFSCREEN_CONVERT_ANIMATED` | `.gif` non vide |
| ZIP par lot | `OFFSCREEN_BUILD_ZIP_BLOB` | `.zip` non vide |
| Capture d'onglet | pas de `tabCapture` | `TAB_CAPTURE_UNAVAILABLE` |
| Accès aux sites | `permissions.remove`, puis vrai clic sur le bouton **Autoriser l'accès** du bandeau de la fenêtre (`permissions.request`) | bandeau affiché avant et masqué après, accordé (`permissions.contains`), adresse de l'onglet de test visible par `tabs.query` ; l'injection des scripts de contenu est prouvée par le cas MSE |
| Capture MSE -> GIF (fMP4 H.264) | extrait H.264 Baseline synthétique (uniquement des macroblocs I_PCM, construit par `scripts/e2e/h264_fmp4.mjs`, sans encodeur) fourni à un `SourceBuffer` de `MediaSource`, puis `EXPORT_ANIMATED_MEDIA` avec l'élément listé | GIF89a animé d'au moins `3` images distinctes ; le type MSE utilisé doit être exactement `video/mp4; codecs="avc1.42E01E"` |
| MP4 direct, HLS à la demande (fMP4), ZIP | parcours partagés avec l'exécution Chromium | octets exacts, structure des boîtes, entrées ZIP et CRC |
| Referer sur un hôte de segments (`referer-scope`) | téléchargement lancé sans inspection préalable d'un flux HLS dont l'hôte des segments n'est nommé que par la playlist média, sur une seconde adresse de boucle locale derrière un serveur qui répond `403` sans le bon Referer | octets exacts, au moins une requête sur le second hôte, chaque requête portait le Referer ; prouve l'hôte initiateur Firefox et la réécriture de la règle (ignoré avec une note si `127.0.0.2` ne peut pas être lié) |
| HLS en direct : refus sans enregistrement, **Enregistrer** puis **Arrêter & sauver**, flux qui se termine seul | `OFFSCREEN_RECORD_HLS_LIVE`, fichier tampon OPFS | nombre d'octets croissant pendant l'enregistrement, fichier tampon, segments contigus, octets exacts, tampon nettoyé |
| Capture MSE | hook du monde MAIN -> pont de contenu -> écouteur de pont de l'arrière-plan | sortie WebM depuis un `MediaSource` alimenté par un extrait enregistré dans le navigateur |
| Capture MSE -> GIF (WebM) | `EXPORT_ANIMATED_MEDIA` avec l'élément MSE listé : export de la vidéo seule, mise en attente dans le même processus, découpe et conversion | GIF89a de plusieurs images et de taille non nulle |
| Pistes vidéo et audio séparées | fusion progressive | fichier fusionné avec une piste vidéo et une piste audio, chacune avec des blocs de média |
| Vidéo -> GIF et sticker WhatsApp | décodage `<video>` dans la page d'arrière-plan, encodeurs GIF et WebP | GIF89a à plusieurs images ; RIFF/WEBP avec blocs `ANIM` et `ANMF` |
| Pack Stickers & GIF (`.zip` et `.wastickers`) | `OFFSCREEN_BUILD_STICKER_PACK` | entrées, icône de plateau, fichiers de métadonnées, CRC |
| Pack Stickers & GIF avec une capture MSE (GIF) | un PNG puis l'élément MSE WebM listé (ajouté avec le constructeur de la popup `buildStickerPackItem`) dans le pack enregistré, exporté avec `EXPORT_STICKER_PACK` : préparation par élément et conversion `packPrepare` dans la page d'arrière-plan | deux entrées GIF et `pack_info.json` avec `stickerCount` `2` (donc aucun élément en échec), CRC, le sticker MSE en GIF animé avec au moins `3` images distinctes |

Les extraits vidéo et audio sont enregistrés dans Firefox sans interface (canvas et oscillateur via `MediaRecorder`), envoyés au serveur de test local, puis servis à l'extension ; le `MediaRecorder` de Firefox ne produit pas de MP4, les variantes MP4 de la fusion de pistes séparées ne sont donc couvertes que par les tests unitaires. L'extrait H.264 du cas capture MSE fMP4 vers GIF n'est pas enregistré : `scripts/e2e/h264_fmp4.mjs` l'écrit octet par octet (une barre qui se déplace sur un dégradé, `64x64`, `30` images), sans encodeur ni paquet npm.

Le cas fMP4 H.264 n'est signalé `SKIPPED` que si `MediaSource` n'accepte aucun des types `avc1` candidats, avec les résultats de `isTypeSupported` et `canPlayType`. Si `MediaSource` accepte un autre profil `avc1` mais pas exactement `video/mp4; codecs="avc1.42E01E"`, le cas échoue : le type fourni au `SourceBuffer` doit être celui de l'extrait. En local, un cas `SKIPPED` laisse le script sortir avec le code `0` ; en mode strict, comme en CI, le cas échoue, et la CI installe `libavcodec` pour que Firefox le décode. C'est un choix délibérément différent du parcours fMP4 de Chromium, qui reste `SKIPPED` même en mode strict.

Le profil fixe `extensions.background.idle.timeout` à la période d'appel de maintien en vie plus `5` s (`25000` ms), et le serveur de test retarde chaque segment de sous-titres de la moitié du délai de téléchargement de l'extension, sur assez de segments pour que la construction dure environ `60` s : la page d'arrière-plan ne survit que si chaque appel remet à zéro le délai d'inactivité. Le contrôle peut échouer : avec un délai d'inactivité inférieur à la période d'appel (`5000` ms), le même cas a échoué avec `Could not establish connection. Receiving end does not exist.`, ce qui montre aussi qu'une réponse `runtime.sendMessage` en attente ne garde pas la page en vie. Firefox ne décharge jamais une page d'arrière-plan inspectée par les outils de développement : une vérification manuelle avec **Examiner** ouvert ne peut pas détecter cet échec.

Particularités du banc Firefox : Firefox est lancé avec `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` (sinon BiDi refuse d'ouvrir les pages `moz-extension://`), et l'accès aux sites est accordé avec `extensions.webextOptionalPermissionPrompts` à `false` et un vrai clic via `input.performActions` (`permissions.request` refuse le `userActivation` de `script.callFunction`).

Le cas d'accès aux sites retire d'abord `<all_urls>` avec `permissions.remove` (sous Firefox `161`, le module temporaire l'a déjà à l'installation), ouvre `popup.html` dans un onglet, vérifie que le bandeau est visible, clique sur **Autoriser l'accès** à la position du bouton, attend que `permissions.contains` soit vrai et que le bandeau soit masqué, puis vérifie que `tabs.query({})` renvoie un onglet dont l'adresse est exactement celle de la page de test (une requête `{ url }` avec cette adresse ne trouvait rien : elle contient un port, qu'un motif de correspondance n'accepte pas) ; les cas étendus s'exécutent avec cet accès. `npm run test:e2e` (Chromium, qui charge le dossier du dépôt tel quel) vérifie l'inverse : le bandeau reste masqué.

- `FIREFOX_PATH` remplace la recherche de l'exécutable Firefox.
- `E2E_FIREFOX_SKIP_SMOKE=1` saute les six premiers cas (dont la construction lente des sous-titres) pendant la mise au point.
- `E2E_FIREFOX_TIMEOUT_MS` remplace le délai de garde de l'exécution (entier positif en ms, `300000` par défaut, soit `300` s). À son expiration, l'exécution échoue, la connexion BiDi est fermée et Firefox est arrêté.
- `MOZ_LOG` est transmis tel quel à Firefox s'il est défini ; sinon le script journalise les modules de décodage des médias, pour qu'un échec de décodage apparaisse dans la sortie.

Hors mode strict, un exécutable Firefox introuvable affiche `SKIPPED` et sort avec le code `0`, un cas sauté affiche `SKIPPED` sans faire échouer l'exécution, et un cas jamais exécuté est listé `NOT RUN`. Le mode strict (`--strict` ou `CI_E2E_STRICT=1`) ne doit pas réduire la couverture :

- un exécutable Firefox introuvable est un échec ;
- un cas `SKIPPED` est un échec ;
- `E2E_FIREFOX_SKIP_SMOKE=1` avec `--strict` est une erreur ;
- chaque cas attendu (les six cas de fumée et les cas étendus) doit rendre un résultat : un cas jamais exécuté est un échec.

Un cas en échec fait toujours échouer l'exécution. Robustesse du script :

- la sortie standard et la sortie d'erreur de Firefox sont gardées dans un tampon borné (les `200` dernières lignes) et affichées seulement en cas d'échec ;
- si Firefox s'arrête en cours d'exécution, l'exécution échoue aussitôt au lieu d'attendre un délai ; les commandes BiDi envoyées après la fermeture de la connexion échouent immédiatement ;
- une fois l'exécution interrompue (expiration du délai de garde ou arrêt de Firefox en cours d'exécution), aucun autre cas ne démarre et les attentes de page s'arrêtent aussitôt ; les cas restants sont signalés comme non exécutés ;
- aucun cas n'est relancé.

## Intégration continue

Le job `e2e-firefox` de `.github/workflows/ci.yml` s'exécute en parallèle du job principal `test` à chaque push sur `main` et à chaque pull request, sur un runner `ubuntu-24.04` épinglé en même temps que le paquet `libavcodec60`, qui n'existe que sous Ubuntu 24.04. Il télécharge Firefox `161.0.1` depuis l'archive officielle de Mozilla (`archive.mozilla.org`), vérifie l'archive par son SHA-256 épinglé, installe `libavcodec60` depuis Ubuntu (la version de Mozilla ne décode le H.264 qu'au travers des bibliothèques FFmpeg du système), puis lance `npm run test:e2e:firefox -- --strict`. Comme le runner n'a aucun périphérique audio, le job démarre aussi avant l'exécution un démon PulseAudio avec une sortie nulle (null sink) : l'enregistrement audio dans le navigateur a besoin d'un `AudioContext` en cours d'exécution.

## Liste de contrôle manuelle

Ce que l'exécution automatisée ne peut pas juger. Installer l'archive comme indiqué dans le README, puis :

- [ ] Ouvrir la fenêtre sur une page web : le bandeau d'avertissement ("Media Harvest n'a pas encore accès aux sites web...") et le bouton **Autoriser l'accès** s'affichent. Si l'accès est déjà accordé (un module temporaire sous Firefox `161` l'a déjà), le retirer d'abord depuis le menu Extensions ou `about:addons` pour voir le bandeau.
- [ ] Cliquer sur **Autoriser l'accès** et accepter l'invite de Firefox : la fenêtre se ferme.
- [ ] Rouvrir la fenêtre : le bandeau a disparu.
- [ ] Recharger la page : ses médias sont détectés (les médias chargés avant l'autorisation ne sont pas capturés).
- [ ] Solution de repli si le bouton échoue : ouvrir `about:addons`, sélectionner Media Harvest, **Permissions**, et activer l'accès à tous les sites.
- [ ] Ne pas ouvrir **Examiner** sur le module pendant les vérifications.
- [ ] Sur un site réel, télécharger un flux et un enregistrement en direct, et vérifier que les fichiers se lisent avec le son.
- [ ] Sur un site réel dont le lecteur alimente des `SourceBuffer` fMP4 séparés pour la vidéo et l'audio, lancer une capture MSE et vérifier que le fichier se lit avec le son (le cas MSE automatisé utilise une seule piste WebM).
- [ ] Sur le même genre de site (`SourceBuffer` fMP4), exporter la capture en GIF depuis l'overlay et vérifier que le GIF suit la vidéo sur la durée du preset au lieu de rester figé sur une image (le cas fMP4 H.264 synthétique à piste unique est désormais automatisé sous Firefox aussi ; ce qui reste manuel, c'est un site réel avec des `SourceBuffer` fMP4 séparés pour la vidéo et l'audio : un vrai encodeur, des changements de débit adaptatif, de l'audio).
- [ ] Sur une page avec une capture MSE, cliquer le bouton GIF de sa carte dans la popup et vérifier le GIF, puis cliquer **+ Pack**, ouvrir le tiroir des packs et exporter le pack. L'exécution automatisée ne peut pas ouvrir la popup de la barre d'outils (ce n'est pas un contexte de navigation WebDriver BiDi) : elle construit les messages GIF et **+ Pack** avec le code de la popup, puis exporte le pack enregistré par message. Le test Chromium clique dans la vraie popup.
- [ ] Ouvrir la fenêtre : aucun bouton **Flux >512 Mo sur disque** ni de panneau latéral n'apparaît, et **Capturer onglet** affiche le message traduit "indisponible".
