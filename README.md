<table width="100%">
  <tr>
    <td align="left" width="120">
      <img src="https://assets.opencut.app/branding/symbol.svg" alt="OpenCut Logo" width="100" />
    </td>
    <td align="right">
      <h1>OpenCut</h1>
      <h3 style="margin-top: -10px;">A free and open source video editor for web, desktop, and mobile.</h3>
    </td>
  </tr>
</table>

[![Discord](https://img.shields.io/discord/1386309140057690133?label=Discord&logo=discord&logoColor=fff&color=5865F2&style=flat)](https://discord.gg/zmR9N35cjK)
[![X](https://img.shields.io/badge/follow-%40opencutapp-000?logo=x&logoColor=fff&style=flat)](https://x.com/opencutapp)
[![License: MIT](https://img.shields.io/badge/license-MIT-green?style=flat)](LICENSE)

## Nimi edition

The Nimi desktop and hosted web entries use OpenCut Classic from [OpenCut-app/opencut-classic](https://github.com/OpenCut-app/opencut-classic/tree/cf5e79e919144200294fb9fed22a222592a0aeea). Its source and MIT notice live in `classic/`. The original OpenCut rewrite at `e668010778568641babef2cc40be4703ae6916d6` remains under `apps/` and `crates/`. The Nimi edition starts at the Classic project library.

Use Node 24.22.3 and pnpm 10.34.7. This desktop wave resolves App Tools, SDK, Kit and the Windows companion from the shared Nimi checkout archives listed in `pnpm-workspace.yaml`. Run `pnpm install --frozen-lockfile` with those archives available. Launch with `pnpm exec nimi-app dev --shell electron` under a signed-in Nimi Home. For same-machine browser development, enable Developer Mode in Nimi Home and run `pnpm exec nimi-app dev --platform web`. Approve the project in Home on first use, open the App URL printed by the command, and sign in to connect to the local Runtime over WebRTC.

Run `pnpm exec nimi-app test` for TypeScript, the subtitle timing regression and the upstream Classic suite. Use the lifecycle build and pack commands with `--target desktop-universal`. For hosted Web, set `NIMI_WEB_VERSION` and `NIMI_WEB_ARCHIVE` and run `pnpm run build:web:release`. Public-release preflight requires the selected versions on npm. The root [user guide](NIMI_APP.md) covers editing and storage.

### Development acceptance

On Windows x64, two Desktop-supervised development registrations ran the shared managed-web editor from `pnpm dev`. Each project imported a different spoken video, generated timed captions through the configured local Whisper model, exported an H.264/AAC MP4, and retained media and editable captions after quitting and resuming the same registration. The second project also exercised splitting, undo, redo, caption editing, scrolling to the last available model, and cancelling transcription without inserting a duplicate track. OpenCut passed its renderer typecheck, 193 Classic tests and the transcript timing regression.

This verification used App Tools 0.16.0-rc.34, SDK 0.24.0-rc.16, Kit and the Windows companion 0.24.0-rc.28, nimi-coding 0.7.1 and Vite 8.3.8. The initial App Tools 0.16.0-rc.32 adopt preview rejected the upstream FFmpeg dependency release. [The App Tools fix](https://github.com/nimiplatform/nimi) is in Nimi commit `fc11ba2b41`; the App uses its complete local tarball. The public dependency preflight remains blocked until the selected candidates are on npm. The OpenAI and DashScope routes returned provider failure and timeout respectively during this run. Storefront packaging and the hosted Web archive were checked locally. The browser sign-in button reached Nimi's official account page; an installed-App run and a hosted browser-to-PC caption result are separate acceptance stages.

## Status

**OpenCut is being rewritten from the ground up.** What's coming:

- An Editor API
- First-class third party plugins (made possible by a plugin-first architecture)
- Desktop, mobile, and browser from one codebase (Rust core)
- MCP server (for AI agents)
- Headless mode (automation, batch rendering)
- A scripting tab directly in the editor

You can still find the previous version at [opencut-app/opencut-classic](https://github.com/opencut-app/opencut-classic), which is the one to reach for today. [opencut.app](https://opencut.app) still runs the classic version. The rewrite will live at [new.opencut.app](https://new.opencut.app) until it's ready to take over.

## Development

Install [proto](https://moonrepo.dev/proto) if you haven't already:

**Linux, macOS, WSL:**

```sh
bash <(curl -fsSL https://moonrepo.dev/install/proto.sh)
```

**Windows (PowerShell):**

```powershell
irm https://moonrepo.dev/install/proto.ps1 | iex
```

If shims fail to run, allow local scripts for your user:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

From the repo root:

```sh
proto use    # installs the tools pinned in .prototools
```

```sh
moon run web:dev       # localhost:5173
moon run api:dev       # localhost:8787
moon run desktop:dev   # see apps/desktop/README.md
```

## Contributing

We're not set up to take outside contributions yet while the architecture is being designed. If you want to follow along, ask questions, or just hang out, [join the Discord](https://discord.gg/zmR9N35cjK) or [open an issue](https://github.com/opencut-app/opencut/issues).

## Sponsors

OpenCut is supported by companies that believe in open source creator tools.

- [**fal.ai**](https://fal.ai?utm_source=github-opencut&utm_campaign=oss): Generative image, video, and audio models all in one place.

Want your logo here? Reach out at [sponsor@opencut.app](mailto:sponsor@opencut.app).

## License

[MIT](LICENSE)
