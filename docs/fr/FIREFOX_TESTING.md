[English version](../FIREFOX_TESTING.md)

# Media Harvest - Tests sous Firefox

La version Firefox exécute le travail hors écran dans sa page d'arrière-plan (voir la section du README "Version Firefox (expérimentale)"). Deux vérifications la couvrent : un test de fumée automatisé sans interface et une courte liste de contrôle manuelle pour ce que le test automatisé n'atteint pas.

## Test de fumée automatisé

`npm run test:e2e:firefox` (`scripts/e2e_firefox.mjs`) empaquette l'archive Firefox à partir des fichiers commités (`HEAD`, comme tout empaquetage) dans un dossier temporaire, il faut donc commiter avant de le lancer, lance Firefox sans interface avec un profil jetable, installe l'archive comme module temporaire via WebDriver BiDi (`webExtension.install`, Firefox `138` ou plus récent) et envoie des messages d'exécution depuis une page de l'extension :

| Cas | Chemin exercé |
|---|---|
| Conversion d'image PNG -> JPG | `OFFSCREEN_CONVERT_IMAGE` (canvas) |
| Piste de sous-titres HLS -> SRT | `OFFSCREEN_BUILD_SUBTITLE_BLOB` (téléchargement et fusion des segments) |
| Export audio -> WAV | `OFFSCREEN_DECODE_WAV` (Web Audio) |
| Export GIF animé | `OFFSCREEN_CONVERT_ANIMATED` (canvas et encodeur GIF) |
| ZIP par lot | `OFFSCREEN_BUILD_ZIP_BLOB` |
| Capture d'onglet | doit échouer avec `TAB_CAPTURE_UNAVAILABLE` |

Chaque cas réussi doit produire un fichier non vide dans le dossier de téléchargement temporaire. Le profil fixe `extensions.background.idle.timeout` à la période d'appel de maintien en vie plus `5` s (`25000` ms), et le serveur de test retarde chaque segment de sous-titres de la moitié du délai de téléchargement de l'extension, sur assez de segments pour que la construction dure environ `60` s : la page d'arrière-plan ne survit que si chaque appel remet à zéro le délai d'inactivité. Le contrôle peut échouer : avec un délai d'inactivité inférieur à la période d'appel (`5000` ms), le même cas a échoué avec `Could not establish connection. Receiving end does not exist.`, ce qui montre aussi qu'une réponse `runtime.sendMessage` en attente ne garde pas la page en vie. Firefox ne décharge jamais une page d'arrière-plan inspectée par les outils de développement : une vérification manuelle avec **Examiner** ouvert ne peut pas détecter cet échec.

- `FIREFOX_PATH` remplace la recherche de l'exécutable Firefox.
- Sans Firefox, le script affiche `SKIPPED` et sort avec le code `0` ; `--strict` (ou `CI_E2E_STRICT=1`) en fait un échec.

## Liste de contrôle manuelle

Installer l'archive comme indiqué dans le README, puis :

- [ ] Ouvrir `about:addons`, sélectionner Media Harvest, **Permissions**, et activer l'accès à tous les sites (Firefox n'accorde pas les permissions d'hôte à l'installation ; sans elles, les téléchargements de médias d'une autre origine échouent).
- [ ] Ne pas ouvrir **Examiner** sur le module pendant les vérifications.
- [ ] Flux HLS ou DASH à la demande : télécharger depuis la fenêtre, le fichier se lit avec le son.
- [ ] Flux à piste audio séparée : le fichier fusionné contient les deux pistes.
- [ ] Flux HLS en direct : **Enregistrer**, attendre plus de `60` s, **Arrêter & sauver**, le fichier se lit.
- [ ] Lecteur MSE seul (aucun manifeste capturé) : télécharger l'entrée MSE, le fichier se lit.
- [ ] Export GIF et sticker WhatsApp depuis un `.mp4` (décodage `<video>` dans la page d'arrière-plan).
- [ ] Export du Pack Stickers & GIF (`.zip` et `.wastickers`).
- [ ] **Capturer onglet** affiche le message traduit "indisponible" ; aucun bouton d'écriture directe sur disque ni de panneau latéral n'apparaît.
