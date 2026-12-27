# Trail Planner

Générateur de **boucles de sortie** (trail, rando, VTT) au départ d'un point GPS, pour une **durée cible**, calibré sur **vos propres traces GPX / FIT** (distance, dénivelé, fréquence cardiaque).

Site **100 % statique** (HTML + modules ES JavaScript, Leaflet via CDN) : aucun build, aucun serveur, déployable tel quel sur **GitHub Pages**. Vos traces sont traitées **localement dans votre navigateur** (`localStorage`) — rien n'est envoyé à un serveur tiers hors APIs publiques de cartographie/altitude.

## Fonctionnalités

- **Calibration personnelle** : importez vos fichiers `.gpx` ou `.fit` (glisser-déposer). Pour chaque activité : distance, D+, temps en mouvement, FC moyenne/max. Détection automatique du sport (course / rando / VTT), modifiable à la main. **Détection des doublons à l'import** (même sortie ré-importée, y compris dans un autre format) ; activités et modèle persistés dans le `localStorage`, les nouveaux imports affinent le modèle existant. **Section repliable** : une fois repliée, seules les estimations d'allure (km/h à plat, min/100 m de D+) restent visibles.
- **Modèle d'estimation intelligent** :
  - régression linéaire `temps = a × distance + b × D+` (moindres carrés sous contrainte de positivité) ;
  - **normalisation par la fréquence cardiaque** : chaque activité est ramenée à une intensité d'endurance de référence (IF = FC moy / FC seuil, référence 0,80) avant la régression — le curseur d'effort (tranquille / endurance / soutenu) ajuste ensuite la durée prédite et estime la FC moyenne attendue ;
  - **détection de valeurs aberrantes** robuste (médiane/MAD, deux passes) ;
  - calibration provisoire dès la première activité (proportions de **Naismith** ajustées à sa durée), régression à partir de 2 activités et repli sur le preset Naismith sans activité.
- **Génération de boucles** : graphe des chemins OpenStreetMap autour du point de départ (API Overpass), altitudes SRTM 30 m (OpenTopoData, mises en cache), puis recherche randomisée de boucles (marche aléatoire sortante + retour par Dijkstra pénalisant le chemin aller) ; 3-4 suggestions diverses, notées par adéquation à la durée cible, part de sentier et dénivelé.
- **Cache local des chemins et du graphe** : les chemins Overpass sont stockés dans le `localStorage` (validité 7 jours) par zone géographique et par option « petites routes » ; une zone en cache plus large couvre les demandes plus petites autour du même départ, et le graphe construit est conservé en mémoire pour la session. Les régénérations autour du même départ ne sollicitent plus les instances Overpass.
- **Contraintes de génération** (section repliable « Contraintes avancées ») : D+ maximal, part de sentier minimale, écart maximal à la durée cible, et exclusion de types de voies (escaliers, rues piétonnes, pistes carrossables) — pour privilégier une boucle roulante, très nature ou peu exigeante. Si aucune boucle ne respecte toutes les contraintes, la sélection est assouplie et vous en êtes averti.
- **Visualisation carte** (fond OSM ou relief OpenTopoMap) et **export GPX** de chaque boucle. Chaque boucle est **orientée pour commencer par la montée** et affiche des **flèches de sens de parcours** ; un bouton **Masquer/Afficher** par boucle permet de n'en montrer qu'une pour comparer les superpositions. Un clic sur la carte déplace le départ **sans effacer** les suggestions affichées.
- **Profil altimétrique interactif** : chaque boucle affiche son profil distance × altitude, coloré par pente (bleu = descente, vert = plat, jaune/orange/rouge = montée de plus en plus raide), avec D− et pente maximale. Survoler (ou toucher) le profil déplace un **curseur synchronisé sur la carte** et affiche distance parcourue, altitude et pente instantanées — pour repérer concrètement où se trouvent les difficultés.

## Mise en ligne (GitHub Pages)

1. Poussez le dépôt sur `main` : le workflow `.github/workflows/pages.yml` déploie automatiquement le site.
2. Dans **Settings → Pages**, choisissez **Source : GitHub Actions** (une seule fois).
3. L'URL est fournie dans l'onglet **Actions** du déploiement (format `https://<user>.github.io/trail-planner/`).

En local, n'importe quel serveur statique suffit :

```bash
python3 -m http.server 8000
# puis ouvrir http://localhost:8000
```

## Utilisation

1. **Calibration** : importez vos traces GPX/FIT dans la section « Calibration ». Le modèle se recalcule automatiquement ; vérifiez le sport détecté de chaque activité (une sortie VTT ne doit pas calibrer un modèle de course à pied).
2. **Point de départ** : cliquez sur la carte (ou « Ma position »).
3. **Sortie souhaitée** : sport, durée cible, tolérance, effort, répétition autorisée (30 % par défaut), petites routes (activées par défaut car elles relient souvent les sentiers entre eux), et au besoin **contraintes avancées** (D+ max, sentier min, écart de durée max, types de voies exclus).
4. **Générer des boucles** : patientez pendant le téléchargement des chemins puis des altitudes (la première génération est la plus longue ; chemins et altitudes sont ensuite en cache). Cliquez sur « Voir sur la carte » ou « Exporter GPX ».

Réglages FC : FC max et FC seuil (LTHR) sont estimés automatiquement (LTHR = 87 % de la FC max observée) et modifiables dans « Réglages fréquence cardiaque ».

## Le modèle en détail

- **Statistiques d'activité** : distance device si disponible (`gpxdata:distance`, champ FIT `distance`), sinon somme GPS ; D+ par algorithme à hystérésis (seuil 4 m) sur le profil altimétrique ; temps en mouvement = segments à vitesse ≥ 0,3 m/s (gaps plafonnés à 30 s) ; FC moyenne pondérée par le temps.
- **Régression** : `temps(h) = a × dist(km) + b × D+(km)`, coefficients ≥ 0 (NNLS à 2 variables, micro-ridge contre la singularité). Interprétation : `1/a` = allure à plat en km/h, `b × 6` = minutes par 100 m de D+.
- **Normalisation FC** (si ≥ 2 activités avec FC) : `temps_norm = temps × (IF / 0,80)` avec `IF = FC_moy / LTHR` borné à [0,50 ; 1,15]. Prédiction à l'effort `E` : `temps = temps_norm × 0,80 / E`. FC estimée affichée = `E × LTHR`.
- **Presets Naismith** (repli) : rando 5 km/h + 600 m D+/h ; course 10 km/h + 100 m D+/6 min ; VTT 15 km/h + 100 m D+/6 min. Avec une seule activité, les deux coefficients sont multipliés par un même facteur pour reproduire sa durée ; avec au moins 2 activités, la régression prend le relais.
- **Avertissements affichés** : échantillon < 3 activités, R² < 0,5, activités exclues (outliers).

## Génération des boucles

1. Distance cible déduite du modèle (inversion de la formule avec le ratio D+/distance médian de vos activités) ; rayon de recherche Overpass = distance / 2,2 (800 m – 8 km) ; **tant qu'aucune boucle n'est dans la tolérance de durée, le rayon est automatiquement augmenté** (×2 puis ×4, jusqu'à 8 km).
2. Graphe : les ways OSM (`path`, `footway`, `track`, `trail`, `steps`, `pedestrian`, + petites routes et liaisons `tertiary` en option) ; nœuds dédupliqués par coordonnée (~1 m) ; coût des routes pénalisé pour favoriser les sentiers, les axes `primary` et `secondary` restant exclus. **Le départ est accroché au réseau principal dans un rayon de 500 m** (score = longueur du réseau − 2×distance) plutôt qu'au simple nœud le plus proche, qui peut appartenir à un fragment isolé de quelques mètres — cause fréquente du « aucune boucle trouvée ».
3. Altitudes : **tuiles Terrarium AWS** (zoom 13, ~20 m/pixel, décodage bilinéaire via canvas dans le navigateur) en primaire — pas de quota ni de clé, quelques tuiles par génération ; repli sur les API Open-Meteo puis open-elevation (soumises à des quotas par IP, d'où le choix des tuiles en primaire) ; déduplication des points par clé de cache (4 décimales) ; cache `localStorage` (préfixe `tp_ele_v3_`) ; interpolation le long des ways pour combler les trous.
4. 160 itérations : marche aléatoire sortante (préférence directionnelle, sentiers et **éloignement du départ** pour des boucles plus longues) jusqu'à 35-55 % de la distance cible, puis Dijkstra de retour au départ avec pénalité ×5 sur les sentiers déjà empruntés, mais ×1,25 seulement sur les routes afin de permettre les allers-retours d'accès → boucle. Filtrage distance (0,25–2,4× la cible). **Sélection : les boucles dans la tolérance de durée sont prioritaires** (score pondéré 3× l'écart de durée, puis sentier et D+) ; à défaut, les plus proches de la cible sont proposées avec le badge « proche de la cible » ; déduplication par recouvrement d'arêtes, top 4. **Les contraintes avancées filtrent les boucles candidates** (D+ max, sentier min, écart de durée max) et les types de voies exclus sont retirés du graphe avant construction ; si le filtrage ne laisse aucune boucle, la sélection retombe sur les candidates sans contrainte en le signalant à l'écran.
5. **Répétition autorisée** : pourcentage des segments uniques empruntés plusieurs fois, sans distinction entre routes et chemins, rapporté à la longueur totale des segments uniques. Une boucle simple affiche 0 % et un aller-retour pur 100 %. Au-delà du réglage (30 % par défaut), un malus de score et un avertissement sont appliqués ; à 0 %, toute répétition est fortement pénalisée, à 100 % elle ne l'est plus.

## Sources de données et quotas

| Service | Usage | Limites publiques |
|---|---|---|
| Overpass API (5 instances : `overpass-api.de`, `kumi.systems`, `private.coffee`, `z` et `lz4.overpass-api.de`) | chemins OSM | retries temporisés sur 429/502/503/504, timeout client 35 s, repli sans petites routes puis zone réduite (−40 %), messages d'erreur explicites, ways mis en cache local (7 jours) par zone et option « petites routes » |
| Tuiles terrain AWS `elevation-tiles-prod` (Terrarium, SRTM ~30 m), secours Open-Meteo Elevation (DEM 90 m) puis open-elevation | altitudes | S3/CloudFront **sans quota ni clé**, CORS ouvert ; décodage canvas dans le navigateur ; repli automatique entre sources ; cache local |
| Tuiles OpenStreetMap / OpenTopoMap | fond de carte | usage modéré |

Le cache d'altitudes et le cache des chemins Overpass (7 jours, par zone et par option « petites routes ») dans le navigateur réduisent fortement les appels lors des générations suivantes dans la même zone.

## Confidentialité

- Activités, réglages, caches d'altitudes et de chemins : `localStorage` de votre navigateur uniquement.
- Les requêtes Overpass/OpenTopoData ne contiennent que des coordonnées de zone, jamais vos traces.
- **Ne committez pas vos traces GPX/FIT dans ce dépôt** (elles révèlent votre domicile et vos données de santé), surtout si le dépôt est public.

## Développement

Aucune dépendance, aucun build : les modules ES de `js/` sont chargés directement par le navigateur et par Node.

```
index.html            interface
css/style.css         styles
js/geo.js             haversine, cap, RNG déterministe
js/profile.js         D+ (hystérésis), temps en mouvement, moyennes pondérées
js/gpx.js             parseur GPX (trkpt/rtept, extensions hr/distance tout namespace)
js/fit.js             parseur FIT binaire (records, sessions, timestamps compressés, champs développeur)
js/activity.js        statistiques d'activité, détection du sport, presets Naismith
js/model.js           régression NNLS, normalisation FC, outliers MAD, prédiction
js/graph.js           graphe, Dijkstra (tas binaire), nœud le plus proche
js/overpass.js        requête et récupération des ways OSM
js/zone-cache.js      cache local des ways Overpass (localStorage, TTL 7 j) et du graphe (mémoire)
js/elevation.js       altitude : tuiles Terrarium (maths, décodage, bilinéaire) + API de secours, cache, interpolation
js/loops.js           génération de boucles, export GPX
js/loop-profile.js    profil altimétrique des boucles (distances cumulées, D+/D−, pentes, échantillonnage)
js/app.js             interface et carte Leaflet
tests/                suite Node (parseurs, modèle, graphe, boucles, APIs simulées)
```

Tests :

```bash
npm test        # ou : node tests/run-tests.js
```

## Limites connues

- Le graphe OSM ne connecte que les ways partageant un nœud exact : les croisements sans nœud commun ne sont pas empruntables et le réseau peut être très fragmenté. L'app compense en accrochant le départ au réseau principal proche (jusqu'à 500 m du clic, signalé à l'écran) et en élargissant automatiquement la zone de recherche, mais certains secteurs restent difficiles.
- Le D+ des boucles vient des tuiles Terrarium (SRTM ~30 m) : moins précis qu'un altimètre barométrique, les petits dénivelés peuvent être lissés et le D+ sous-estimé. Comparez les premières estimations à vos ressentis.
- Avec 2 activités seulement, la régression est exacte par construction mais fragile : importez 4-5 sorties variées par sport.
- Les durées estimées sont des indications ; les quotas des APIs publiques peuvent limiter les générations dans une même journée.
