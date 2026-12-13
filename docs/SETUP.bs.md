# Postavljanje Lathonia organizacije na GitHubu

Ovo radiš ti, na svom računaru. Skripta nikad ne pravi organizaciju i ne mijenja plan ni plaćanje.
Repozitoriji su javni ili privatni prema redu `repositoryVisibility` u `config/org.yaml`.

## 1. Napravi organizaciju (tvoj korak)

1. U GitHubu napravi novu organizaciju (Settings > Organizations > New organization) s planom **Free**.
2. Ime (login) organizacije može biti bilo koje slobodno ime. Firma se i dalje zove Lathonia.
3. Upiši to ime u `config/org.yaml`, u red `org:`. To je jedino mjesto gdje se piše; sve ostalo se
   pravi iz njega.
4. U Settings > Authentication security uključi obaveznu dvofaktorsku prijavu.

`npm run features` pokaže šta izabrani plan daje, a šta preskače.

Na Free planu pravila grana, wiki, okruženja s odobravanjem, secret scanning i CodeQL rade samo na
**javnim** repozitorijima, zato je postavljeno `repositoryVisibility: public`. Svaki repozitorij tada
sam nosi pravila (pull request, potpisani commitovi, odobrenje vlasnika koda, provjera "Lathonia gate"
mora proći). Samo `.github-private` (profil za članove) ostaje privatan.

Javno znači: svako na internetu može čitati kod, issues, wiki i pull requestove, uključujući GitHub
imena članova timova i zapise o isplatama u `contracts`. Pisati mogu samo timovi. Lozinke, ključevi i
`.env` fajlovi nikad ne idu u repozitorij; secret scanning blokira poznate tajne pri pushu.

Kad pređeš na Team, promijeni `plan` u `config/org.yaml` i ponovo pokreni skriptu.

## 2. Pripremi računar

- Node.js 22 ili noviji, git i GitHub CLI (`gh`).
- Prijava sa potrebnim dozvolama:

```bash
gh auth login
gh auth refresh -h github.com -s admin:org,repo,workflow,project
```

## 3. Raspakuj i provjeri

Raspakuj `lathonia.zip`. Dobiješ dva git repozitorija, `org-config` i `platform`, jedan pored drugog (skripta uzima web aplikaciju iz `../platform`).

```bash
cd org-config
bash setup.sh --plan
```

Ovo samo pokazuje šta bi se promijenilo.

## 4. Primijeni

```bash
bash setup.sh
```

Skripta traži da upišeš ime organizacije (`lathoniagroup`) prije nego što išta promijeni. Pravi timove,
37 repozitorija, pravila (rulesets), sigurnosnu konfiguraciju, okruženja, oznake, početne fajlove i
projekte. Na kraju ispiše šta GitHub ne dozvoljava preko API-ja, pa to uradiš rukom:

- kategorije u Discussions (spisak ispiše skripta),
- prikazi (views) u projektima,
- prva stranica svakog wikija (otvori Wiki, sačuvaj ponuđenu Home stranicu), pa `bash setup.sh --wiki`,
- u Settings > Actions provjeri da workflow iz tuđih forkova čeka tvoje odobrenje (skripta to postavlja),
- drugi vlasnik organizacije sa sigurnosnim ključem, za hitni pristup.

## 5. Ljudi

Ljudi se dodaju samo kroz `config/teams.yaml` i pull request u `org-config`. Računovodstvo, operativa,
pravni tim i nezavisna provjera su verifikovane uloge: prije dodavanja provjeri identitet i licencu.
Dok nisu popunjene, nijedna isplata ne može proći.

## 6. Kad tim naraste

Postavi `genesisMode: false` u `config/org.yaml` i pokreni `bash setup.sh`. Od tada ni osnivači ne mogu
zaobići pravila.
