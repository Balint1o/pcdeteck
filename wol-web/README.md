# Wake-on-LAN Webes Vezérlő (`wol-web`)

Egyszerű, külső csomagoktól mentes (tiszta Node.js) weboldal és helyi szerver, amellyel az ugyanazon a Wi-Fi / LAN hálózaton lévő számítógépeket tudod bekapcsolni böngészőből (telefonról vagy más eszközről).

## Indítás

```powershell
cd C:\Users\buday\wol-web
node server.js
```

Vagy indítsd el a `start.bat` fájlt.

Alapértelmezett port: `3000` (módosítható a `PORT` környezeti változóval).
Opcionális PIN-védelem: állítsd be a `WOL_PIN` környezeti változót indulás előtt.

```powershell
$env:WOL_PIN="1234"; node server.js
```

## Fontos tudnivaló

- **Hol fusson a szerver?** Egy olyan eszközön a Wi-Fi / LAN hálózaton, amely be van kapcsolva akkor is, amikor a cél számítógép ki van kapcsolva (pl. Raspberry Pi, mini PC, NAS, router, otthoni szerver, vagy Android telefonon Termux).
- **Windows tűzfal:** Ha másik eszközről (pl. telefonról) nem nyílik meg a `http://<helyi-ip>:3000` oldal, engedélyezd a `3000`-es TCP portot a Windows tűzfalon a privát (otthoni) hálózaton.
- **Cél gép beállítása:** A bekapcsolni kívánt gép BIOS/UEFI-jében és a hálózati kártya illesztőprogramjánál engedélyezni kell a **Wake-on-LAN (Magic Packet)** funkciót.
