# Passaparola

A'dan Z'ye 23 harflik kelime oyunu. Tek başına oynanır ya da canlı oyun kurulur:
sunucu bir PIN alır, oyuncular aynı adresi açıp PIN ile katılır.

## Dosyalar

- `index.html`: oyunun tamamı (arayüz, sorular, oyun mantığı)
- `server.js`: sayfayı sunar ve `/ws` ucunda PIN odalarını tutar
- `render.yaml`: Render ayarları (ücretsiz Node web servisi)

## Yerelde çalıştırma

    npm install
    npm start

Sonra http://localhost:3000 adresini aç.

## Render'a kurulum

1. Bu depoyu GitHub'a koy.
2. Render panelinde New > Blueprint seç, depoyu bağla. Ayarlar `render.yaml` dosyasından okunur.
3. Deploy bitince verilen onrender.com adresini oyuncularla paylaş.

## Bilinmesi gerekenler

- Açık oyunlar sunucunun belleğinde durur; sunucu yeniden başlarsa oyun biter.
- Bağlantısı kopan oyuncu 30 saniye içinde geri gelirse puanıyla devam eder.
  Sayfayı yenileyen oyuncu yeni oyuncu sayılır.
- Oyunu kuran kişi sekmeyi kapatırsa oyun herkes için biter.
- Bir odada en çok 50 oyuncu puan alır.
