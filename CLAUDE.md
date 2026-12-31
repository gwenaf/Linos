# Linos

Blind test open-source, portable, hors ligne. Un binaire Go unique sert la page de pilotage (`/control`, PC hôte), l'affichage du jeu (`/host`, TV) et les manettes joueurs (`/play`, mobile, rejointes via QR code). Specs complètes : `docs/SPECS.md`.

## Stack

- Backend : Go pur, `CGO_ENABLED=0` obligatoire (binaire unique cross-plateforme, lançable depuis clé USB).
- Dépendances Go autorisées : `coder/websocket`, `skip2/go-qrcode`, `dhowden/tag`, `grandcat/zeroconf`, `golang.org/x/text`. Le reste = stdlib. Toute nouvelle dépendance doit être justifiée.
- Front : TypeScript + Vite + Preact (`@preact/signals`), buildé dans `web/dist` puis embarqué via `embed`.
- Décisions techniques : `docs/ARCHITECTURE.md`. Protocole : `docs/PROTOCOL.md`.
- Médias lus par `<audio>`/`<video>` natifs du navigateur. Go ne décode jamais de média.

## Arborescence

```
cmd/linos/          point d'entrée, câblage uniquement
internal/server/    HTTP : pages, /ws, /media, /cover, /api/*, /qr.png, /edit (/media, /cover, /api/* sauf /api/log, /qr.png et /edit réservés au PC hôte)
internal/game/      logique de jeu (salon, lobby, buzz, pistes, scores, états), testable sans réseau
internal/ws/        transport WebSocket : rôles, lecture/écriture vers game.Room
internal/network/   adresses IP locales pour le QR code ; règle de pare-feu Windows
internal/mdns/      annonce blindtest.local
internal/pack/      gamepacks (manifest.json + médias locaux), validation
internal/tags/      import rapide : fichiers audio envoyés, tags lus, pack dossier généré
web/                front Vite ; web/embed.go embarque web/dist dans le binaire
web/src/ws.ts       connexion WebSocket commune (reconnexion, jetons)
web/src/control.tsx pilotage de la partie (PC hôte ou téléphone maître du jeu)
web/src/host.tsx    affichage du jeu (TV) : médias, dévoilements, indices
web/src/play.tsx    manette mobile
web/src/edit.tsx    éditeur de packs (PC hôte) : questions à gauche, question ouverte à droite
web/src/waveform.tsx forme d'onde pour découper un extrait (crêtes calculées par le navigateur)
web/src/rounds.ts   types de manche (préréglages) et résumé en clair des règles, pour l'éditeur
web/src/merge.ts    fusion à trois voies des manifests, pour deux éditeurs sur un même pack
docs/               specs
```

Ordre de dev : serveur + protocole WebSocket d'abord, tout le reste se branche dessus.

## Conventions

- Code simple : pas d'abstraction sans deuxième implémentation réelle.
- Médias : fichiers locaux uniquement, aucune plateforme de streaming (voir `docs/ARCHITECTURE.md`).
- Go : `gofmt`, `go vet` propres. Erreurs retournées, pas de `panic` hors `main`.
- Tests Go : couverture 100 % exigée par `scripts/coverage.sh` (pre-commit, pull requests, release). Exclus : `main()` des commandes, les fichiers générés (première ligne `// Code generated <outil>. DO NOT EDIT.`) et une fonction dont le commentaire de doc finit par `//coverage:ignore <raison>` (exception justifiée, relue en revue). Logique de jeu testée sans réseau via `Room.Connect`/`Receive`.
- Code, identifiants et commentaires en anglais ; docs et specs en français.
- Commits : Conventional Commits (`feat:`, `fix:`, `chore:`…).
- Licence AGPL-3.0.

## Commandes

```sh
git config core.hooksPath .githooks   # une fois après clone : active le pre-commit
go vet ./...
sh scripts/coverage.sh                            # tests + couverture 100 % exigée
sh scripts/mutation.sh ./internal/game            # test de mutation (gremlins), à la demande : plusieurs minutes par paquet
cd web && npm install && npm run build && cd ..   # front, à rebuilder avant go build
CGO_ENABLED=0 go build -o bin/linos ./cmd/linos   # packs à placer dans bin/packs/
cd web && npm run e2e && cd ..                    # test de fumée navigateur (Chrome ou Edge, CHROME_PATH sinon)
git tag v0.1.0 && git push origin v0.1.0     # release : binaires Windows/macOS/Linux + image Docker (release.yml)
```

Variables d'environnement :

- `LINOS_HOME` : dossier contenant `packs/` et `linos.log` (défaut : dossier de l'exécutable). Avec `go run`, l'exécutable est dans un dossier temporaire : lancer `LINOS_HOME=bin go run ./cmd/linos`.
- `LINOS_LOG_LEVEL` : `debug` pour tracer chaque requête et message WebSocket (défaut : info).
- `LINOS_WEB_DIR` : servir le front depuis le disque (`web/dist`), avec `npm run dev` dans `web/` qui rebuild à chaque modification.
- `LINOS_ADDR` : adresse d'écoute (défaut `:49154`).
- `LINOS_EDIT` : `off` désactive l'éditeur `/edit`.
- `LINOS_ADMIN_TOKEN` : jeton (32 caractères min.) qui, saisi sur `/login`, donne les droits du PC hôte sur un serveur auto-hébergé. Désactive l'ouverture du navigateur.
- `LINOS_PUBLIC_URL` : adresse que les téléphones ouvrent (code QR), quand Linos ne la voit pas : conteneur, reverse proxy. Ex. `http://192.168.1.20:49154`, `https://quiz.example`.
- `LINOS_BROWSER` : `off` n'ouvre pas le navigateur au démarrage (tests, développement).

Le hook `pre-commit` vérifie `gofmt`, `go vet` et la couverture quand des `.go` sont stagés, et lance `npm run lint` / `typecheck` dans `web/` si ces scripts existent.
