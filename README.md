# JaKoChat

Discord で日本語⇔韓国語を翻訳する、Vencord 用プラグインです。

- **送信**: 日本語で書いてそのまま送ると、相手（友達 / 恋人）に合わせた自然な韓国語に翻訳されて送信されます。チャンネルごとにオン/オフできます。
- **受信**: 韓国語のメッセージのボタンを押すと、日本語訳が表示されます。スラングや呼び方のニュアンスの解説も見られます。
- 翻訳には Claude（Anthropic）を使います。

Windows 版の Discord に、Vencord と JaKoChat をまとめて入れる仕組みです。

## 導入方法

次のどちらかで入れられます。

1. [Releases](https://github.com/ryuto-alt/jakochat/releases/latest) から `JaKoChat-Setup.cmd` をダウンロードして、ダブルクリックする。
2. PowerShell に次の一行を貼り付けて実行する。

```powershell
powershell -ExecutionPolicy Bypass -c "irm https://github.com/ryuto-alt/jakochat/releases/latest/download/install.ps1 | iex"
```

インストール中に Discord が再起動されることがあります。終わったら Discord の「設定 → Vencord → プラグイン」で JaKoChat をオンにしてください。

## Anthropic の API キーが必要です

翻訳には、各自の Anthropic API キーが必要です。キーは使った分だけ課金される従量課金です。

1. <https://platform.claude.com/settings/keys> でキーを発行する。
2. Discord の「設定 → Vencord → プラグイン → JaKoChat」のキー欄に貼り付ける。

キーはあなたの PC の中にだけ保存され、翻訳のときに Anthropic の API へ直接送られます。他のサーバーには送られません。

## 自動更新

Vencord 本体と JaKoChat は GitHub Actions で毎日自動ビルドされ、更新があるとインストール先に自動で反映されます。新しい版が入ると Discord 内に通知が出るので、クリックするか Discord を再起動すると反映されます。

## アンインストール

`%APPDATA%\JaKoChat\Uninstall-JaKoChat.cmd` をダブルクリックしてください。

## ライセンスとソース

JaKoChat は [Vencord](https://github.com/Vendicated/Vencord)（GPL-3.0）をもとにしており、同じく GPL-3.0 で公開しています。

- JaKoChat のソース: <https://github.com/ryuto-alt/jakochat>
- Vencord のソース: <https://github.com/Vendicated/Vencord>

Vencord への変更は [`ci/vencord.patch`](ci/vencord.patch) にまとまっています。ライセンス全文は [LICENSE](LICENSE) を参照してください。
