# Protocole Linos

## Conventions

- Une seule connexion WebSocket par client, sur `/ws`.
- Chaque message est un objet JSON : `{ "type": "buzz", "data": { ... } }`. `data` est omis quand il n'y a rien à transmettre.
- Le serveur fait autorité : il tient l'état, les chronos, les règles et les scores. Les clients ne font qu'afficher et envoyer des intentions.
- Le serveur identifie toujours l'émetteur par sa connexion et son jeton de session, jamais par un pseudonyme fourni dans le message. Le rôle est attribué par le serveur, jamais déclaré par le client.
- Le serveur horodate à la réception les messages `buzz` et `answer`. Les points de rapidité sont calculés avec cet horodatage.
- Le chrono d'une piste démarre quand l'écran hôte envoie `media-started`, et non à l'envoi de `track-start`. Le temps de chargement du média ne pénalise donc personne.
- Reconnexion : le client renvoie `join` avec son jeton ; après `welcome`, le serveur envoie `state`, l'état complet de la partie. Une page rechargée reprend donc là où en est la partie.

## Pages et rôles

Le binaire sert trois pages. Le rôle d'une connexion découle de la page et de sa provenance : le serveur refuse ainsi un `validate` envoyé depuis un téléphone.

- `/control` → rôle `control` : page principale, ouverte sur le PC hôte. L'hôte y dirige la partie (configuration, lancement, pause, piste suivante), voit les réponses des joueurs, valide, affiche les indices et corrige les scores. Un bouton ouvre `/host` dans une nouvelle fenêtre. En validation `auto`, `control` dirige toujours la partie mais ne valide pas.
- `/host` → rôle `host` : affichage du jeu (TV ou second écran). Joue les médias et affiche la partie, sans aucune autorité.
- `/play` → rôle `player` : joueur sur téléphone. Il buzze, répond, choisit un thème, utilise un joker et mise.
- La page demande son rôle à la connexion : `/ws?role=control` ou `/ws?role=host` ; sans paramètre, le rôle est `player`.
- Les rôles `control` et `host` ne sont accordés qu'aux connexions provenant de la machine hôte : adresse de bouclage **et** en-tête `Host` local (protection contre le DNS rebinding). Sinon la connexion est refusée (HTTP 403).
- **Téléphone maître du jeu** : pour jouer avec un seul écran (`/host` en plein écran sur le PC), `control` crée une invitation (`master-invite`) affichée en QR code. Le téléphone se connecte sans paramètre de rôle et envoie `join` avec `invite` : il obtient le rôle `control` et un jeton de maître du jeu. L'invitation est à usage unique et expire après 2 minutes ; le jeton permet ensuite de se reconnecter.
- Messages réservés : `identify`, `buzz` → `player` ; `validate`, `skip` et autres commandes de pilotage → `control`. Un message hors rôle reçoit `error` avec le code `forbidden`.
- En partie par équipes, les points sont comptés par équipe. Un buzz ou une réponse d'un membre engage toute l'équipe.

## Messages

Sens : `C → S` client vers serveur, `S → C` serveur vers client(s).

### Connexion et lobby

- Chaque connexion peut envoyer 40 messages d'affilée puis 20 par seconde ; au-delà, les messages sont ignorés sans couper la connexion.
- `join` (C → S) : rejoindre la partie. Contient `token` (jeton de session ou de maître du jeu) s'il existe, ou `invite` (code d'invitation maître du jeu ou de reconnexion). Un seul salon par serveur : aucun nom de salon. Invitation inconnue ou expirée : `error` `invalid-invite`.
- `welcome` (S → C) : réponse à `join`. Contient le jeton (nouveau ou confirmé), le rôle attribué par le serveur, le pseudonyme éventuel et l'état de la partie (`state`).
- `master-invite` (C → S, `control`) : créer une invitation maître du jeu. Le serveur répond `master-invite` avec `code` et `expiresIn` (secondes).
- `reconnect-invite` (C → S, `control`) : créer une invitation de reconnexion pour le joueur `name`, dont le téléphone a perdu son jeton. Le serveur répond `reconnect-invite` avec `code`, `name` et `expiresIn`. Le QR code affiché ouvre `/play?invite=<code>` : le téléphone reprend la place du joueur (jeton, nom, équipe, score). À usage unique, valable 2 minutes, annulée si le joueur est exclu. Joueur inconnu : `error` `unknown-player`.
- `state` (S → C) : état complet de la partie, envoyé juste après chaque `welcome`, adapté au rôle. Contient toujours `state`, `lobby` (comme `lobby-update`), `scores` (comme `results` de `game-end`) et `configured` si un pack est choisi. Pendant une partie, contient aussi `track` (comme `track-start` pour ce rôle), `trackState` (`loading`, `live`, `ended`), `found` (éléments trouvés), `round`, `paused` (comme `game-paused`), `holder` (comme `buzz-accepted`), `elapsed` (secondes de piste jouées, si `live`), `trackEnd` (comme `track-end`, si `ended`), `eliminated`, `tiebreak` (équipes du départage), `pick` (comme `theme-pick-request`, pendant un choix de thème, sans `track`), `wager` (comme `wager-request`, pendant les mises, sans `track`) et, pour un joueur, `jokers` (restants), `doubled`, `canBuzz`, `canAnswer` et `answered` (éléments auxquels son équipe a déjà répondu, en mode simultané).
- `leave` (C → S) : quitter le salon.
- `identify` (C → S) : choisir son pseudonyme. Caractères de contrôle et de sens d'écriture retirés ; un nom sans caractère visible (espaces, caractères invisibles) est refusé (`invalid-name`). Un joueur qui ne s'est pas nommé est oublié à sa déconnexion : son jeton ne sert plus.
- `join-team` (C → S) : rejoindre une équipe. Contient le nom de l'équipe ; l'équipe est créée si elle n'existe pas (8 au maximum, noms comparés sans tenir compte de la casse). Un nom vide quitte l'équipe. Une équipe vide et sans points est supprimée. Si le maître du jeu a créé des équipes (`teamsFixed` dans `lobby-update`), un nom inconnu est refusé (`teams-fixed`) : les joueurs choisissent parmi elles.
- `lobby-update` (S → C) : `players` (pour chacun : `name`, `team`, `ready`, `connected` et `captain` pour le capitaine de son équipe), `teams` (noms des équipes), `teamsFixed` (le maître du jeu a créé des équipes) et `state`. Envoyé à chaque changement de joueur, d'équipe, de statut prêt ou de connexion ; pendant une partie, seulement aux postes de pilotage, à chaque connexion ou déconnexion.
- `list-packs` (C → S, `control`) : lister les packs du dossier `packs/`. Réponse `packs` : pour chacun `name`, `title` et `error` s'il est invalide ou utilise une fonction pas encore gérée.
- `configure` (C → S, `control`, en `lobby` ou `ready`) : choisir le pack (`pack` : nom dans `packs/`) et le contrôle (`control` : `master`, le maître du jeu valide, ou `auto`, Linos valide ; par défaut `game.control.default` du pack, sinon `master`) et `pauseOnLeave` (faux par défaut : un joueur déconnecté ne met pas la partie en pause, voir `technical-pause`). Diffuse `configured` avec `pack`, `control`, `pauseOnLeave`, `title`, `author`, `rounds` (noms) et `tracks` (nombre). Pack introuvable, invalide, utilisant une fonction pas encore gérée ou combinaison impossible (contrôle non autorisé par le pack, réponses orales en `auto`, réponses simultanées orales, classement sans réponses simultanées) : `error` `invalid-pack` avec le détail.
- `kick` (C → S, `control`) : expulser un joueur, dans tout état. Contient `name`. Le joueur est retiré (son jeton ne vaut plus rien), son équipe le perd, et s'il avait la main le buzz se rouvre.
- `create-team` (C → S, `control`, en `lobby` ou `ready`) : créer une équipe (`team`). Une équipe créée par le maître du jeu reste même vide ; tant qu'il en existe une, les joueurs ne peuvent plus créer la leur. Nom invalide : `invalid-name` ; 8 équipes au plus : `too-many-teams`.
- `delete-team` (C → S, `control`, en `lobby` ou `ready`) : supprimer une équipe (`team`) ; ses joueurs restent, sans équipe. Inconnue : `unknown-team`.
- `move-player` (C → S, `control`, en `lobby` ou `ready`) : mettre le joueur `name` dans l'équipe `team` (`""` : aucune). Inconnus : `unknown-player`, `unknown-team`.
- `set-captain` (C → S, `control`, dans tout état) : nommer `name` capitaine de son équipe (sinon `no-team`). Pendant un choix de thème, `theme-pick-request` est renvoyé avec le nouveau `chooser`.
- `kicked` (S → C) : un joueur a été expulsé. Contient `name`. Le téléphone expulsé reçoit le message puis sa connexion est fermée.
- `ready` (C → S, `player`, en `lobby` ou `ready`) : le joueur signale qu'il est prêt ou non. Contient `ready` (vrai ou faux, obligatoire). Réservé aux joueurs identifiés.
- `error` (S → C) : erreur. Contient un code et un message. Un message envoyé dans un état où il n'est pas accepté reçoit le code `wrong-state`.

### Partie

- `start-game` (C → S, `control`, en `lobby` ou `ready`) : lancer la partie. Refusé (`not-ready`) en `lobby`, sauf avec `{force: true}` : le maître du jeu lance sans attendre les joueurs pas prêts. Refusé (`no-host`) tant qu'aucun écran `host` n'est connecté. Remet les scores à zéro.
- `end-game` (C → S, `control`) : terminer la partie manuellement.
- `game-start` (S → C) : la partie commence. Contient `title`, `control`, `tracks` (nombre de pistes prévues) et `jokers` (jokers double par équipe pour la partie). Refusé sans pack (`no-pack`) ou si les manches ne sélectionnent aucune piste (`empty-playlist`).
- `pause` / `resume` (C → S, `control`) : mettre en pause ou reprendre la partie. `resume` est aussi accepté en pause technique : la partie continue sans les joueurs absents, tolérés jusqu'à leur retour. Sans écran `host`, `resume` laisse la partie en pause technique.
- `game-paused` (S → C) : la partie est en pause. `reason` vaut `control` (commande `pause`) ou `technical`. En pause technique, contient aussi `hostMissing` et `missingPlayers` ; renvoyé à chaque changement de connexion. Pendant une pause, les buzz en attente sont annulés, le joueur qui a la main la garde et le chrono s'arrête.
- `game-resumed` (S → C) : la partie reprend, automatiquement quand l'écran hôte et les joueurs absents sont revenus, ou sur `resume`.
- `abort` (C → S, `control`) : annuler la partie.
- `game-end` (S → C) : fin de partie. Contient `reason` (`ended` ou `aborted`) et `results` : équipes et joueurs sans équipe, triés par score décroissant. Suivi d'un `lobby-update` : retour au lobby.
- `score-adjust` (C → S, `control`) : corriger le score d'un joueur ou d'une équipe. Contient `name` (joueur) ou `team` (équipe) et `delta`.
- `score-update` (S → C) : nouveau score. Contient `name` (joueur sans équipe) ou `team`, et `score`. Les points d'un joueur en équipe vont à son équipe.

### Manche

- `round-start` (S → C) : une manche est annoncée. Contient `index`, `name`, `tracks` (nombre de pistes), `mode` et `via` (comment on y répond), et de quoi expliquer ses règles sur les écrans : `round` (la manche telle que le pack l'écrit, sans ses pistes, dont les identifiants donneraient des réponses), `rules` et `themes` du pack, `teams` (vrai si des équipes jouent). Sa première piste (ou son choix de thème, ses mises) attend que le maître du jeu la lance avec `skip` ; l'instantané donne alors `trackState` `round`, sans piste. Absent pour un pack sans manches.
Une « équipe » désigne ci-dessous une équipe (`team`) ou un joueur sans équipe (`name`).

- `theme-pick-request` (S → C) : avant une piste d'une manche `theme-pick`, une équipe doit choisir un thème. Contient `picker`, `chooser` (pseudonyme du joueur dont le téléphone choisit : le joueur lui-même, ou le capitaine de l'équipe) et `themes` (thèmes de la manche ayant encore une piste non jouée). Le choix tourne entre les équipes connectées dans l'ordre fixé au premier choix de la manche par son `picker` : `rotation` (défaut, ordre alphabétique), `last` (score croissant), `first` (score décroissant) ou `random` ; une équipe arrivée en cours de manche passe après les autres. Le capitaine d'une équipe est le premier joueur à l'avoir rejointe ; s'il la quitte, le premier membre restant par ordre alphabétique lui succède ; s'il est déconnecté, le premier membre connecté choisit à sa place. Pendant un choix, chaque changement de connexion renvoie `theme-pick-request`. S'il ne reste aucun thème, la piste est sautée. Si l'équipe qui choisit est exclue, la suivante choisit.
- `pick-theme` (C → S, `player`) : choix du thème (`theme` : identifiant) par le `chooser` de l'équipe désignée (sinon `not-your-pick`). Thème absent ou épuisé : `unknown-theme`. Avec `pickScope` `track` (défaut) de la manche, une piste non jouée de ce thème est tirée au sort ; avec `theme`, toutes ses pistes non jouées s'enchaînent dans l'ordre du pack : le `total` de `track-start` augmente d'autant. `control` peut passer le choix avec `skip`.
- `theme-picked` (S → C) : thème choisi. Contient l'équipe et `theme`. L'équipe devient propriétaire de la piste qui suit, ou de toutes les pistes du thème : `track-start` contient `owner`, `headStart` et `exclusive`. Pendant l'avance (`owner.headStart`, en temps de piste joué), seul le propriétaire peut buzzer ou répondre ; avec `owner.exclusive`, lui seul joue la piste. Une autre équipe qui trouve gagne ses points multipliés par `owner.othersMultiplier` (1 par défaut), plus `owner.othersBonus` ; le propriétaire perd alors `owner.stolenPenalty`, plus ces points avec `owner.stolenLosesPoints` (en réponses simultanées, à la fin de la piste comme les autres points).
- `head-start-over` (S → C) : fin de l'avance du propriétaire ; le buzz s'ouvre aux autres équipes.
- `wager-request` (S → C) : avant une piste au barème `wager`, chaque équipe doit miser. Contient `limits` : pour chaque équipe, `max` (son score, 0 au minimum) et `placed`. La piste démarre quand toutes les équipes connectées ont misé ; une équipe exclue n'est plus attendue. `control` peut passer la piste avec `skip`.
- `wager` (C → S, `player`) : mise de son équipe. Contient `amount` (entre 0 et `max`, sinon `invalid-wager`) ; hors période de mise : `wrong-state`. Une bonne réponse rapporte la mise, une mauvaise la retire.
- `wagered` (S → C) : une équipe a misé (sans le montant).
- `use-joker` (C → S, `player`) : jouer un joker avant que la piste démarre (choix du thème, mises ou chargement ; sinon `wrong-state`). Contient `type` : seul `double` existe (`unknown-joker` sinon) ; il double les points positifs de l'équipe sur la piste. Nombre par partie : `rules.jokers.double` du pack ; une manche avec `jokers.double` à 0 les interdit. Plus de joker, ou piste déjà doublée : `no-joker`.
- `joker-used` (S → C) : une équipe a joué un joker. Contient l'équipe et `type`.
- `eliminated` (S → C) : fin d'une manche avec `eliminate` : les équipes les moins bien classées sont éliminées (égalité : ordre alphabétique ; au moins une équipe reste). Contient `units`. Une équipe éliminée ne peut plus buzzer ni répondre (`not-allowed`). Avec `game.end.type` `elimination`, la partie se termine quand il ne reste qu'une équipe.
- `team-draw` (S → C) : avant l'annonce d'une manche dont le pack demande un tirage (`draw` : `teams`, `fair`), les joueurs nommés sont répartis en équipes, qui remplacent celles en place. Contient `teams` (pour chacune : `team`, `captain`, `members` dans l'ordre du tirage, capitaine exclu, et `score` de départ), `fair` et `jokers` (jokers de nouveau disponibles par équipe). Avec `fair`, les joueurs sont distribués du meilleur score au moins bon, chacun dans la plus faible des équipes les moins nombreuses : les meilleurs sont capitaines ; sinon le tirage est au hasard. Chaque équipe part avec la moyenne des scores de ses joueurs, qui gardent chacun le leur ; les éliminations sont effacées et l'équipe a ses propres jokers. Suivi d'un `lobby-update` envoyé à tous, puis de `round-start`. Moins de deux joueurs : pas de tirage. Un joueur arrivé après le tirage joue seul.
- `round-end` (S → C) : fin de manche. Contient `index`, `name` et `results` (comme `game-end`).
- `tiebreak` (S → C) : les pistes sont épuisées et les premiers sont à égalité, avec `game.tiebreak.type` `sudden-death` : une piste de mort subite (tirée parmi `game.tiebreak.themes`, ou toutes les pistes non jouées) est ajoutée. Contient `units` ; les autres équipes ne peuvent pas jouer. Tant que l'égalité persiste et qu'il reste des pistes, une nouvelle mort subite suit.

### Piste

- `track-start` (S → C) : nouvelle piste, en état « chargement » : le buzz reste fermé. Tous reçoivent `index`, `total`, `roundTrack` et `roundTracks` (place de la piste dans sa manche et nombre de pistes de celle-ci), `round` (-1 sans manches), `duration`, `mode` (`buzz` ou `simultaneous`), `via` (`oral` ou `device`), `attempts`, `rebound`, `pauseOnBuzz` et `guesses`.
  - L'écran hôte reçoit en plus `media` (URL `/media/…`), `start`, `playbackRate` (1 par défaut), `outro` (secondes jouées après la fin, en fondu ; 0 arrête le média), `outroMedia` et `outroStart` si un autre fichier joue l'outro (à vitesse normale, depuis `outroStart`), `reveal` et `hints` ; il gère lui-même dévoilements et indices sur son lecteur.
  - Les joueurs ne reçoivent que `label`, `type` et, pour un `choice`, `choices` et `choicesAt`. `control` reçoit les éléments complets, réponses comprises, `next` (les éléments de la piste suivante, quand elle est dans la même manche et déjà connue) et `rounds` : pour chaque manche, `round` (indice) et `index` (sa première piste), pour la barre d'avancement ; ces débuts bougent quand un thème ajoute des pistes.
- `media-started` (C → S, `host`) : la lecture a réellement commencé. Le chrono de la piste démarre et le buzz s'ouvre. Hors chargement : `error` `wrong-state`.
- `timer-start` (S → C) : chrono lancé. Contient `index` et `duration`. Le chrono s'arrête pendant les pauses et pendant qu'un joueur a la main ; la piste se termine quand `duration` a été jouée.
- `reveal` (S → C, `host`) : étape de dévoilement. Champs d'une étape du manifest : `at`, `audio`, `video`, `blur` (px), `pixelate` (taille des pixels), `grayscale` (0 à 1), `image` (photo fixe à la place de la vidéo, `""` la retire). Flou, pixelisation et gris varient linéairement jusqu'à l'étape suivante qui les fixe. En fin de piste tout est dévoilé ; un audio garde sa photo.
- `hint` (S → C) : indice à afficher, déclenché par le chrono (manifest) ou par `show-hint`.
- `show-hint` (C → S, `control`) : afficher un indice immédiatement.
- `choices` (S → C) : réponses proposées pour un élément de type `choice`.
- `buzz-available` (S → C) : le buzz est ouvert pour le destinataire, par exemple à la fin de l'avance du propriétaire ou après un blocage.
- `buzz` (C → S) : le joueur buzze. Aucune donnée : le serveur identifie le joueur via sa session. En mode `simultaneous` : `error` `no-buzz`. Refus, avec `error` : `not-allowed` (éliminé, hors départage, ou avance du propriétaire du thème), `no-attempt-left` (essais épuisés pour l'élément en cours), `rebound` (avec `rebound` `others`, l'équipe qui vient de se tromper attend qu'une autre prenne la main), `locked` (blocage après erreur en cours).
- `team-split` (S → C) : les équipes tirées ne durent que leur manche. À l'annonce de la manche suivante, ou en fin de partie, elles sont défaites : chaque joueur retrouve son score d'avant le tirage, plus ce que son équipe a gagné (ou perdu) depuis. Contient `results` (scores, comme `game-end`), `units` (éliminés : les joueurs d'une équipe éliminée le restent) et `jokers` (jokers restants par pseudonyme : ceux joués par l'équipe ne comptent pas). Suivi d'un `lobby-update` envoyé à tous.
- `buzz-accepted` (S → C) : un joueur a la main. Contient le pseudonyme, son équipe éventuelle, le temps imparti pour répondre (`answerTime`) et `candidates`, les joueurs ayant buzzé dans la même fenêtre de 150 ms, parmi lesquels le gagnant a été tiré au sort (l'écran de jeu fait tourner une roulette s'ils sont plusieurs, pendant `draw` secondes, présent seulement en cas d'égalité ; le temps imparti ne court qu'après). Le temps imparti n'est qu'indicatif avec un maître du jeu, qui voit le décompte et tranche avec `validate` ; en contrôle `auto`, la réponse est comptée fausse une fois ce temps écoulé. Si `pauseOnBuzz` est actif (par défaut), le média et le chrono sont mis en pause pendant la réponse ; sinon ils continuent, et la piste peut se terminer pendant la réponse.
- `buzz-blocked` (S → C) : le buzz est fermé pour le destinataire.
- `answer` (C → S, `player`) : réponse tapée ou choisie sur le téléphone, pour une piste `via` `device` en cours (sinon `oral-answers` ou `wrong-state`). Contient `guess` (libellé ; par défaut le premier élément restant) et `value`. En mode `buzz`, réservé au joueur qui a la main, une réponse par main (`not-your-turn`) : en contrôle `auto`, le serveur valide aussitôt (`answer-result`) ; en `master`, il transmet `answer-submitted` et attend `validate`. En mode `simultaneous`, chaque équipe (ou joueur sans équipe) répond une fois à chaque élément (`unknown-guess` sinon) ; la piste se termine quand tous les joueurs connectés ont répondu à tout. En mode `simultaneous`, une équipe répond une fois par élément : un coéquipier qui répond ensuite reçoit `team-answered`.
- `answer-submitted` (S → C, `control`) : réponse du joueur qui a la main, en mode `buzz` avec maître du jeu. Contient `name`, `team`, `guess`, `value` et `correct` (verdict proposé par Linos). Le maître du jeu décide avec `validate`.
- `validate` (C → S, `control`) : validation de la réponse du joueur qui a la main (orale, ou tapée et transmise par `answer-submitted`). Contient `correct` (obligatoire) et, pour une bonne réponse, `guesses` (libellés des éléments trouvés, plusieurs d'un coup) ou `guess` (un seul ; par défaut le premier non trouvé). Élément inconnu, déjà trouvé ou cité deux fois : `error` `unknown-guess`. Réponse incomplète (des éléments restent à trouver) : avec `answer.partial` `all`, elle compte comme fausse ; avec `each` (défaut), chaque élément trouvé rapporte et `answer.incompletePenalty` est retirée, sans consommer d'essai. Ces deux règles ne concernent que la validation du maître du jeu : sur téléphone, on répond élément par élément. En contrôle `auto` : `error` `auto-control`.
- `answer-result` (S → C) : résultat d'une réponse. Contient `name`, `team` (en mode `buzz`), `guesses` (éléments trouvés, vide si faux), `guess` (le premier, vide si faux), `answers` (la réponse de chaque élément trouvé, par libellé, pour l'écran de jeu), `correct` et `points` (rapidité, fixe ou classement selon le barème de l'élément ; pénalité si faux). Une bonne réponse après une erreur sur le même élément rapporte `scoring.reboundBonus` en plus. En mode `buzz`, diffusé à tous. Bonne réponse avec d'autres éléments restants : essais, rebond et blocages sont remis à zéro et le buzz se rouvre pour tous. Mauvaise réponse : l'équipe consomme un essai, peut être bloquée (`lockout`) ; avec `rebound` `none`, la piste se termine (`missed`), avec `others`, les autres équipes ont la priorité, avec `all`, tout le monde peut rebuzzer. En mode `simultaneous`, envoyé seulement à l'équipe qui a répondu et à `control`, avec `value`, `final` (plus d'essai sur cet élément) et `remaining` (essais restants) ; une mauvaise réponse non finale bloque l'équipe (`lockout`) avant de réessayer ; les points sont appliqués (`score-update`) à la fin de la piste, pour ne pas révéler qui a trouvé.
- `answered` (S → C) : en mode `simultaneous`, un joueur a répondu à un élément. Contient `name`, `team` et `guess`, jamais la justesse de la réponse.
- `lockout` (S → C) : une équipe est bloquée après une mauvaise réponse (`answer.wrongLockout`, en temps de piste joué : pauses et réponses déduites). Contient l'équipe et `duration`. À la fin du blocage, l'équipe reçoit `buzz-available` si le buzz est ouvert.
- `skip` (C → S, `control`) : lancer la manche annoncée, ou passer à la piste suivante en terminant la piste en cours. Après la dernière piste, la partie se termine (`game-end`).
- `track-end` (S → C) : fin de la piste. Contient `index`, `reason` (`found` : tout trouvé, `answered` : tout le monde a répondu, `missed` : mauvaise réponse sans rebond, `time` : durée écoulée, `skipped`) `guesses` avec les réponses et, après des réponses simultanées, `results` : chaque réponse tapée pendant la piste (`name`, `team`, `guess`, `correct`, `points`), cachée jusque-là. La piste suivante attend `skip`.

## États

### Partie

- `lobby` : état initial. Les joueurs rejoignent le salon, s'identifient, choisissent une équipe et se déclarent prêts. Le pack et les règles sont configurés.
- `ready` : tous les joueurs identifiés et connectés sont prêts (au moins un). Seul état où `start-game` est accepté sans `force`. Le serveur bascule automatiquement entre `lobby` et `ready`.
- `in-progress` : la partie est en cours et les manches s'enchaînent.
- `paused` : pause demandée par le maître du jeu. Personne ne peut buzzer ni répondre.
- `technical-pause` : pause automatique quand l'écran hôte perd la connexion, ou, avec `pauseOnLeave` (voir `configure`), qu'un joueur identifié reste déconnecté plus de 15 s ; sans `pauseOnLeave`, la partie continue et le joueur la reprend à son retour (téléphone verrouillé, changement de réseau : revenu avant, la partie continue sans pause). Un joueur qui s'est nommé pendant la partie ne la met pas en pause en partant (on ne peut pas bloquer une partie en la rejoignant puis en fermant la page) ; il compte à la partie suivante. Personne ne peut buzzer ni répondre. Sortie automatique quand tout le monde est revenu, ou manuelle par `control` : `kick` du joueur absent, ou `resume` pour continuer sans lui (impossible sans écran hôte).
- Fin de partie (`end-game` ou `abort`) : `game-end` publie les résultats, puis la partie revient en `lobby`, tous les joueurs « pas prêts ». Équipes et joueurs sont conservés ; les scores repartent à zéro au prochain `start-game`.

### Manche (uniquement pendant `in-progress`)

- `round-intro` : présentation de la manche et de ses règles.
- `theme-pick` : une équipe choisit un thème.
- `wager` : les joueurs misent.
- `playing` : les pistes s'enchaînent.
- `round-ended` : la manche est terminée. Les résultats et éliminations sont affichés.

### Piste (uniquement pendant `playing`)

- `loading` : le média se charge sur l'écran hôte.
- `live` : le média joue et le chrono tourne. Les joueurs peuvent buzzer ou répondre selon les règles.
- `answering` : un joueur a la main après un buzz. Le média et le chrono peuvent être en pause.
- `track-ended` : la piste est terminée. Les réponses et les points sont affichés.
