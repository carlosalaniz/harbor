# Questions people ask

Short answers. The [operator guide](OPERATOR_GUIDE.md) has the details.

## Before you install

**Do I need to know Docker?** No. Harbor uses Docker inside; you work in the browser.

**Does it run on a Raspberry Pi?** No. Harbor needs a 64-bit Intel or AMD processor
([requirements](OPERATOR_GUIDE.md#1-requirements)).

**Windows or a Mac?** Not directly. Use a virtual machine with Ubuntu or Debian on an Intel or AMD computer. WSL does not
work.

**Can I use a machine that already runs other things?** Yes, but read
[what the installer changes](OPERATOR_GUIDE.md#what-the-installer-changes-on-this-machine) first. Harbor does not touch
containers that it did not make, and it does not manage them either.

**Can I use a rented server?** Yes. Set `HARBOR_LAN=off` when you install, so that nothing answers to the whole internet
([installer options](OPERATOR_GUIDE.md#2a-the-one-line-installer-recommended)).

**Is this the Harbor container registry (goharbor.io)?** No. The two projects only share a name.

## Your data

**Where is my data?** On your machine, or on the drive you choose when you install an app. Backups go where you send them.

**Is it encrypted?** A new app is encrypted on disk unless you choose otherwise. This protects a drive that is taken out
or a machine that is switched off. It does not protect against somebody with root rights while the app runs
([encrypted apps](OPERATOR_GUIDE.md#4a2-install-a-whole-app-on-a-drive-encrypted-portable)).

**What are the 12 words for?** They open your backups and your encrypted apps when the machine or your password is lost.
Keep them on paper, away from the machine.

**My machine died. Now what?** You need a backup of your apps, the 12 words, and best also a recovery file
([If this machine dies](OPERATOR_GUIDE.md#4f-if-this-machine-dies-recovery-file)).

**What is not in a backup?** Folders of your own that you gave to an app, and apps that are not encrypted
([backups](OPERATOR_GUIDE.md#4g-backups-of-your-apps-encrypted-incremental-to-several-places)).

## Every day

**Why are my apps off after a restart?** Encrypted apps start after you log in to Harbor once
([why](OPERATOR_GUIDE.md#4a2-install-a-whole-app-on-a-drive-encrypted-portable)).

**I forgot my password.** Reset it [on the machine](OPERATOR_GUIDE.md#if-you-forgot-your-password). Have the 12 words
ready.

**`harbor.local` does not open.** Use the IP address of the machine
([troubleshooting](OPERATOR_GUIDE.md#7-troubleshooting)).

**Do updates install themselves?** Harbor itself: no, you press the button. Apps: only if you turn that on for an app
([updates](OPERATOR_GUIDE.md#4d-your-own-apps-and-updates)).

**Does it work without internet?** Installed apps keep running, unless an app needs the internet itself. Installing and
updating need it.

**Can several people use it?** Harbor has one administrator. Many apps have their own accounts for your family.

## Who can see what

**Can people on the internet open my apps?** Only apps that you publish there
([publishing](OPERATOR_GUIDE.md#6a-publishing-apps-beyond-localhost-exposure)). On a home network, every device in that
network can open an app's page. A new app that does not always ask for its own login gets a password from Harbor
([password in front of an app](OPERATOR_GUIDE.md#one-password-in-front-of-an-app-since-0410-one-per-app-since-0420)).

**Do I need Tailscale?** No. It is one way to reach your apps from outside your home. The one-line installer adds the
program, but no account.

**Does Harbor send anything to its makers?** There is no telemetry today. [PRIVACY.md](PRIVACY.md) lists every service it
calls, among them getharbor.app when you sign in to GitHub.

## Help

**Where do I ask?** [Open an issue](https://github.com/carlosalaniz/harbor/issues/new/choose); questions are welcome there.
For one app, use [the apps repository](https://github.com/carlosalaniz/harbor-apps/issues). A security problem goes
through [SECURITY.md](../SECURITY.md), never in a public issue.

**How do I remove Harbor?** `sudo harbor uninstall` ([what is deleted and what stays](OPERATOR_GUIDE.md#9-uninstall)).

**What does it cost, and what is the licence?** Harbor is free, also in a business. The licence is the GNU AGPL, version 3
or later ([in plain words](../README.md#licence)). The apps in the App Store have their own licences.
