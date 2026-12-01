# Application Android Brayano IA

Application Android qui ouvre le tableau de bord en ligne (`https://brayanoia.onrender.com/app/`) en plein écran,
avec le moteur de Chrome du téléphone (« Trusted Web Activity »). Il n'y a pas de code propre à Android :
toute amélioration du tableau de bord arrive dans l'application sans publier de nouvelle version.

- Identifiant : `com.brayanoia.app`
- Lien de confiance avec le site : `apps/dashboard/.well-known/assetlinks.json`. Il doit contenir l'empreinte SHA-256 de la
  clé qui signe l'application, sinon une barre d'adresse s'affiche en haut de l'application.
  Si l'application est publiée sur le Play Store avec « Play App Signing », ajouter aussi l'empreinte donnée par la
  Play Console (Configuration → Intégrité de l'application) dans ce fichier.

## Construire une nouvelle version

À faire seulement si on change le nom, l'icône, les couleurs ou l'adresse de départ.

1. Augmenter `versionCode` (et `versionName`) dans `app/build.gradle`.
2. Avec le SDK Android (`ANDROID_HOME`) et Java 17 ou plus :

```bash
export BRAYANO_KEYSTORE=/chemin/vers/brayano-release.jks
export BRAYANO_KEYSTORE_PASSWORD=...   # mot de passe de la clé, jamais dans le dépôt
gradle assembleRelease bundleRelease
```

- APK à installer directement : `app/build/outputs/apk/release/app-release.apk`
- Fichier pour le Play Store : `app/build/outputs/bundle/release/app-release.aab`

**La clé de signature (`brayano-release.jks`) et son mot de passe ne sont pas dans le dépôt.** Sans eux, impossible de
publier une mise à jour de l'application déjà installée : les garder en lieu sûr, en deux copies.
