# Hemstyrning som Android-app

Appen är ett eget fönster som visar webbappen (https://peja01.github.io/hemstyrning/).
Allt innehåll hämtas från webben, så **appen uppdateras automatiskt** när webbappen uppdateras.
Du behöver bara installera en ny APK om något i själva appen (mappen `android/`) ändras.

## Installera på telefonen

1. Öppna den här länken på telefonen (i Chrome):
   **https://github.com/peja01/hemstyrning/releases/latest/download/hemstyrning.apk**
2. Filen `hemstyrning.apk` laddas ner. Tryck **Öppna** när nedladdningen är klar
   (eller öppna den från *Filer → Nedladdningar*).
3. Första gången säger Android att Chrome inte får installera okända appar.
   Tryck **Inställningar**, slå på **Tillåt från den här källan**, och gå tillbaka.
4. Tryck **Installera**. Om Play Protect varnar för en okänd app: tryck
   **Mer information → Installera ändå**. (Varningen kommer för att appen inte finns på Google Play.)
5. Öppna **Hemstyrning** från hemskärmen och logga in som vanligt.

Har du redan lagt till webbappen på hemskärmen från Chrome kan du ta bort den genvägen.

## Uppdatera appen

Öppna samma länk igen och installera. Inloggningen och inställningarna finns kvar.

## Så byggs appen

GitHub Actions (`.github/workflows/android.yml`) bygger appen varje gång något i `android/`
ändras på `main` och lägger APK-filen under *Releases*. Bygget kan också startas för hand
under *Actions → Android-app → Run workflow*.

### Signering

Android kräver att varje APK är signerad, och en uppdatering måste ha samma nyckel som
den installerade appen. Utan inställningar används testnyckeln `android/debug.keystore`
(lösenord `android`). Den är publik med flit och ingen hemlighet, men det betyder att
vem som helst skulle kunna bygga en app med samma signatur. Installera därför bara
APK-filer från länken ovan.

Vill du ha en egen nyckel: skapa den med
`keytool -genkeypair -keystore hemstyrning.keystore -alias hemstyrning -keyalg RSA -validity 20000`,
och lägg in repo-hemligheterna (*Settings → Secrets and variables → Actions*):

| Hemlighet | Innehåll |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 -w0 hemstyrning.keystore` |
| `ANDROID_KEYSTORE_PASSWORD` | lösenordet (samma för nyckelfilen och nyckeln) |
| `ANDROID_KEY_ALIAS` | `hemstyrning` |

Byter du nyckel måste appen avinstalleras en gång innan den nya kan installeras.
