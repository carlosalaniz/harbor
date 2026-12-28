# harbor-app

Write an app for [Harbor](https://github.com/carlosalaniz/harbor) on your own computer. You do not need a Harbor
machine. It is for macOS and Linux; nobody has tried Windows yet.

```sh
harbor-app init my-app       # a small app that works, to change into yours
harbor-app validate my-app   # the same rules as Harbor itself
harbor-app try my-app        # run it on the Docker of this computer; Ctrl+C removes it again
harbor-app zip my-app        # my-app.zip, to add in Harbor: App Store, + Your own app
```

`try` needs Docker with Compose (Docker Desktop has both). The other commands need only Node.js and work offline.

How to write an app: [DEVELOPER_PACKAGES.md](https://github.com/carlosalaniz/harbor/blob/main/docs/DEVELOPER_PACKAGES.md).

Licence: AGPL-3.0-or-later. The licences of the software inside are in `THIRD_PARTY_NOTICES`.
