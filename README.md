# Media Cleaner

Application auto-hébergée qui suit les visionnages de vos serveurs **Plex** et **Jellyfin** et propose de supprimer les films et séries que plus personne ne regarde. **Rien n'est jamais supprimé sans votre validation.**

Inspirée de [Tracearr](https://github.com/connorgallopo/Tracearr) pour le suivi et de [Maintainerr](https://github.com/Maintainerr/Maintainerr) pour le nettoyage.

![Nettoyage : propositions de suppression à valider](docs/screenshots/desktop-01-nettoyage.png)

## Captures d'écran

> Captures réalisées avec des données de démonstration. Les affiches sont remplacées par des icônes parce que les faux serveurs n'ont pas d'images.

| Activité en direct | Statistiques |
|---|---|
| ![Activité](docs/screenshots/desktop-02-activite.png) | ![Statistiques](docs/screenshots/desktop-03-statistiques.png) |
| **Médiathèque** | **Historique** |
| ![Médiathèque](docs/screenshots/desktop-04-mediatheque.png) | ![Historique](docs/screenshots/desktop-05-historique.png) |
| **Confirmation avant suppression** | **Réglages** |
| ![Confirmation](docs/screenshots/desktop-07-confirmation-suppression.png) | ![Réglages](docs/screenshots/desktop-06-reglages.png) |

**Sur mobile**

<p>
  <img src="docs/screenshots/mobile-01-nettoyage.png" alt="Nettoyage sur mobile" width="19%">
  <img src="docs/screenshots/mobile-02-activite.png" alt="Activité sur mobile" width="19%">
  <img src="docs/screenshots/mobile-03-statistiques.png" alt="Statistiques sur mobile" width="19%">
  <img src="docs/screenshots/mobile-04-mediatheque.png" alt="Médiathèque sur mobile" width="19%">
  <img src="docs/screenshots/mobile-05-menu.png" alt="Menu sur mobile" width="19%">
</p>

## Fonctionnalités

**Suivi des visionnages**
- Lectures en cours en temps réel sur Plex et Jellyfin : utilisateur, lecteur, plateforme, progression, direct play ou transcodage.
- Historique de toutes les lectures, filtrable par utilisateur, serveur ou titre. L'historique existant de Plex et de Jellyfin est importé (voir plus bas).
- Statistiques sur 7, 30, 90 jours ou 1 an : lectures par jour, utilisateurs, films et séries les plus vus, plateformes, modes de lecture.
- Graphiques de l'**espace disque** (Statistiques > Espace disque) : total des séries et des films, espace occupé selon la dernière lecture, séries et films les plus volumineux, espace récupérable.

**Nettoyage**
- Films et séries uniquement : les bibliothèques de musique sont ignorées.
- Un média devient candidat quand personne ne l'a regardé depuis le délai choisi (1 an par défaut), sur aucun serveur et par aucun utilisateur.
  - Jamais vu : le délai part de la **date d'ajout**.
  - Déjà vu : le délai repart de la **dernière lecture**.
  - Supprimé puis rajouté : Plex et Jellyfin se souviennent des anciennes lectures, mais le délai repart de la **nouvelle date d'ajout** si elle est plus récente. Un média absent à la synchronisation précédente est considéré comme ajouté depuis, même si le serveur annonce une date plus ancienne (celle des fichiers).
- Les séries sont évaluées **en entier** : un seul épisode vu suffit à remettre le compteur à zéro, et la suppression porte sur toute la série.
- Plex et Jellyfin qui partagent les mêmes fichiers sont fusionnés : un même film n'apparaît qu'une fois (rapprochement par IMDb, TMDB, TVDB, sinon titre + année).
- Les films et séries présents **sur un seul des deux serveurs** sont signalés : encart sur la page Activité, badge « Absent de Jellyfin / Plex » et filtre « Sur un seul serveur » dans la médiathèque. Seuls les serveurs activés et déjà synchronisés comptent ; une bibliothèque non surveillée sur un serveur fera apparaître ses médias comme absents.
- Les **fichiers disparus de Jellyfin** sont signalés (page Activité, badge et filtre dans la médiathèque) : Jellyfin garde parfois la fiche d'un média supprimé. À chaque synchronisation, Media Cleaner demande à Jellyfin si les fichiers des médias absents de Plex existent encore (de tous les médias s'il n'y a pas de Plex). Si le dossier de la bibliothèque est vide ou inaccessible (disque démonté), rien n'est déclaré disparu. Le bouton **Relancer l'analyse** lance l'analyse complète de Jellyfin, qui retire ces fiches, puis met à jour Media Cleaner. Une série dont le dossier existe encore garde sa fiche, même sans épisode.
- Le bouton **Analyser les bibliothèques** (page Médiathèque) demande à Plex et à Jellyfin de rechercher les fichiers ajoutés ou disparus, puis met à jour Media Cleaner. Sur Plex, seules les bibliothèques de films et de séries sont analysées ; Jellyfin analyse toutes les siennes. Plex n'indique ni pourcentage ni résultat : l'analyse est considérée comme terminée quand plus aucune bibliothèque n'est en cours d'analyse.
- Un fichier **supprimé à la main** est pris en compte après cette analyse. Par défaut, Plex garde la fiche dans sa corbeille : Media Cleaner ignore les films et les séries dont tous les fichiers y sont, sans vider la corbeille. Si toute une bibliothèque y est, le disque est sans doute démonté et rien n'est retiré.
- La **taille sur le disque** de chaque film et de chaque série (somme des fichiers de tous ses épisodes) s'affiche dans la médiathèque, qui se trie par taille. Elle est recalculée à chaque synchronisation ; les fichiers partagés entre Plex et Jellyfin ne sont comptés qu'une fois.
- Chaque proposition se valide à la main : **Supprimer**, **Garder** pendant une durée, ou **Exclure** définitivement.
- Juste avant de supprimer, l'éligibilité est revérifiée : un média regardé entre-temps, exclu ou en cours de lecture n'est jamais supprimé.
- Liste d'exclusions (film ou série entière) et journal des suppressions avec l'espace libéré.

**Fichiers (WebDAV)**
- Deux fenêtres côte à côte pour ranger ses fichiers : copier, déplacer (boutons, couper-coller ou glisser-déposer), renommer, créer un dossier, envoyer, télécharger et supprimer (avec confirmation).
- Les connexions se renseignent sur la page **Fichiers** : adresse, identifiant et mot de passe (authentification Basic). Chaque fenêtre choisit la sienne.
- Un fichier existant n'est jamais remplacé : l'élément est laissé en place et signalé.
- Les opérations continuent si la page est fermée, mais pas si le conteneur redémarre. Entre deux serveurs différents, les fichiers passent par Media Cleaner et l'original n'est supprimé qu'une fois la copie complète vérifiée.
- Après un rangement, **Analyser les bibliothèques** (page Médiathèque) met Plex et Jellyfin à jour.

**Notifications** : dans l'application, Discord (webhook), Telegram (bot) et e-mail (SMTP), pour les nouvelles propositions et le résultat des suppressions. Discord envoie un seul récapitulatif, par défaut le 1er du mois à 9 h ; la fréquence (mois, semaine, jour ou immédiat), le jour et l'heure se choisissent dans les réglages.

Discord prévient aussi, **sans attendre le récapitulatif**, quand un film ou une série n'est présent que sur Plex ou que sur Jellyfin. L'alerte part quand une deuxième synchronisation, au moins 30 minutes après la première, le confirme : l'autre serveur a ainsi le temps d'analyser un nouveau fichier. Chaque média est signalé une seule fois, sauf s'il revient sur les deux serveurs puis disparaît à nouveau de l'un d'eux. Cette alerte se désactive dans les réglages.

**Interface** web responsive (mobile et ordinateur), un compte administrateur unique.

## Installation

### Unraid

1. Dans l'onglet **Docker**, en bas : **Add Container**, puis dans **Template**, collez l'URL du template :
   `https://raw.githubusercontent.com/ankister/media-cleaner/main/unraid/media-cleaner.xml`
   (ou copiez [`unraid/media-cleaner.xml`](unraid/media-cleaner.xml) dans `/boot/config/plugins/dockerMan/templates-user/`).
2. Vérifiez le port (3000) et le dossier `/mnt/user/appdata/media-cleaner`, puis **Apply**.
3. Ouvrez `http://IP-UNRAID:3000` et créez le compte administrateur.

### Docker Compose

```yaml
services:
  media-cleaner:
    image: ghcr.io/ankister/media-cleaner:latest
    container_name: media-cleaner
    restart: unless-stopped
    ports:
      - "3000:3000"
    environment:
      - TZ=Europe/Paris
    volumes:
      - ./config:/config
```

### Docker

```bash
docker run -d --name media-cleaner -p 3000:3000 -e TZ=Europe/Paris \
  -v /mnt/user/appdata/media-cleaner:/config ghcr.io/ankister/media-cleaner:latest
```

> Si le paquet GHCR est privé, rendez-le public dans GitHub (Packages > media-cleaner > Package settings > Change visibility), ou faites `docker login ghcr.io` sur Unraid.

## Configuration

Tout se règle dans **Réglages** :

1. **Ajoutez vos serveurs** (ajoutez Plex *et* Jellyfin avant la première synchronisation, pour que tous les visionnages soient pris en compte) :
   - **Plex** : URL (`http://IP:32400`) et le token du compte propriétaire ([trouver son token](https://support.plex.tv/articles/204059436-finding-an-authentication-token-x-plex-token/)). Pour que la suppression fonctionne, activez **Paramètres > Bibliothèque > Autoriser la suppression des médias** dans Plex.
   - **Jellyfin** : URL (`http://IP:8096`) et une clé API (**Tableau de bord > Clés API**).
   - Choisissez les bibliothèques à surveiller (toutes les bibliothèques de films et séries par défaut).
2. **Nettoyage** : délai sans lecture (365 jours par défaut) et serveur qui effectue la suppression. Comme les fichiers sont partagés, la suppression passe par un seul serveur, puis l'autre est rafraîchi.
3. **Notifications** : activez Discord, Telegram ou l'e-mail, puis envoyez un test.

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port de l'interface |
| `DATA_DIR` | `/config` | Base SQLite et réglages |
| `TZ` | `Europe/Paris` | Fuseau horaire (statistiques par jour, heure du récapitulatif Discord) |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error` |

## Fonctionnement

- Les lectures en cours sont interrogées toutes les 15 secondes. Une lecture compte comme un visionnage au-delà de 10 minutes ou de 10 % du média.
- Toutes les 6 heures (et au démarrage), les bibliothèques et les visionnages sont synchronisés :
  - **Plex** : tout l'historique de tous les comptes (`/status/sessions/history/all`), puis seulement les nouvelles lectures. Plex n'y inscrit que les médias regardés jusqu'au bout (ou presque).
  - **Jellyfin** : Jellyfin n'a pas d'historique natif.
    - Sans plugin : la date de dernière lecture de chaque film et épisode, pour chaque utilisateur. On obtient la dernière lecture, pas les précédentes.
    - **Recommandé** : installez le plugin officiel **Playback Reporting** (Tableau de bord > Extensions > Catalogue). Media Cleaner importe alors chaque lecture enregistrée par le plugin, avec sa durée, l'appareil et le mode de lecture. Le plugin ne connaît que les lectures postérieures à son installation.
  - Le bouton **Réimporter l'historique** (Réglages > Serveurs) relit tout l'historique. Les doublons sont ignorés.
  - La page Activité affiche le résultat de la dernière synchronisation pour chaque serveur, et les erreurs éventuelles.
- **Diagnostic** (Réglages > Serveurs) : vérifie la connexion, les bibliothèques, les comptes et l'historique disponibles sur le serveur, et ce que Media Cleaner a déjà importé. La version de l'image est affichée en bas du menu.
- Les propositions sont ensuite recalculées. Si un serveur est injoignable, aucune nouvelle proposition n'est créée pour ne pas ignorer ses visionnages.

**Radarr et Sonarr** : la suppression passe aujourd'hui par Plex ou Jellyfin. Le code prévoit des « fournisseurs de suppression » interchangeables (`server/src/cleanup/deleter.ts`) pour ajouter Radarr/Sonarr ensuite, afin de supprimer et ne plus surveiller le média, et d'éviter qu'il soit retéléchargé.

## Développement

Stack : Node.js 22, TypeScript, Fastify, SQLite (better-sqlite3), React, Vite, Tailwind CSS.

```bash
# Faux serveurs Plex (:32401, token plex-token) et Jellyfin (:8097, clé jf-key)
cd server && npm install && npx tsx scripts/mock-servers.ts

# API (port 3000, données dans server/data)
cd server && npm run dev

# Interface (port 5173, proxy vers l'API)
cd web && npm install && npm run dev

# Tests
cd server && npm test
```

## Publication

Chaque push sur `main` publie `ghcr.io/ankister/media-cleaner:latest` via GitHub Actions. Un tag `v1.2.3` publie aussi `1.2.3` et `1.2`.
