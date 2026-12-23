# !sr mahnı sifarişi saytı

## 1. GitHub
1. github.com → New repository (məs. `sr-site`).
2. "uploading an existing file" → ZIP-dən çıxan faylları və `public` qovluğunu sürüşdürün → Commit.
   (`index.html` mütləq `public` qovluğunun içində qalmalıdır.)

## 2. Railway
1. railway.com → New Project → Deploy from GitHub repo → `sr-site`.
2. Variables:
   - `CHANNEL_ID` = kanal ID-niz (UC ilə başlayır; YouTube → Settings → Advanced settings)
   - `PLAYER_KEY` = özünüzün uydurduğunuz gizli söz
3. Settings → Networking → Generate Domain.

## 3. İstifadə
- Saytı belə açın: `https://SIZIN-DOMAIN/?key=GIZLI_SOZ`
  (açarsız açan adam mahnını keçə bilməz).
- "Səsi başlat" düyməsi çıxsa, bir dəfə basın.
- OBS: Browser Source, 1280x720, eyni link.
- Çatda: `!sr mahnı adı`. Siz və moderatorlar: `!skip`.

## Əlavə (istəyə görə)
- `BG_URL` — arxa fon şəklinin linki
- `MAX_MINUTES` — mahnının maksimum uzunluğu (standart 10)

## Qeyd
- YouTube API açarı lazım deyil. Sayt YouTube-un rəsmi olmayan daxili ünvanlarından istifadə edir,
  YouTube onları dəyişsə, kod yenilənməlidir.
- Yayın "Public" olmalıdır.
- Server yenidən başlayanda sıra silinir.
