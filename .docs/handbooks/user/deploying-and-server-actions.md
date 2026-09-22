---
doc: Deploying, rebooting and other server actions
type: handbook
status: active
summary: What deploy_site, reboot_server, reset_deployment_state, update_deployment_script and set_push_to_deploy let you do — deploying a site, rebooting a server, clearing a stuck deployment, replacing what a deployment runs, and turning automatic deploy-on-push on or off — why these are switched off until whoever runs this server turns them on, why most of them only tell you a request was received rather than finished, and what turning automatic deploys on actually hands away.
keywords: [deploy, deployment, reboot, stuck deployment, deployment script, push-to-deploy, quick deploy, automatic deploy, writes off by default, accepted not done]
level: project
audience: user
module: deploying and server actions
sources:
  - src/tools/index.ts
  - src/tools/common.ts
  - src/tools/sites.ts
related:
  - "[[servers-sites-and-deployments]]"
  - "[[configuration]]"
  - "[[error-messages]]"
created: 2026-09-22
updated: 2026-09-22
---

# Deploying, rebooting and other server actions

Five actions here can actually change your servers and sites, rather than just tell you about them: deploying a site, rebooting a server, clearing a stuck deployment, replacing what a deployment runs, and turning automatic deploy-on-push on or off. This page is about those five. For everything you can simply ask about — servers, sites, deployment history — see [[servers-sites-and-deployments]].

## Before any of this works at all: it may be switched off

**A freshly set up copy of this cannot do any of the five things on this page.** Whoever runs the server this connects through has to deliberately turn that on, and can also limit it to specific servers or sites only. This is not a bug and not something you fix on your end — it is the intended, safe starting point, so a new setup cannot accidentally act on your infrastructure just because something asked it to.

If it is switched off, or an action is aimed at a server or site nobody allowed, you get back a plain explanation instead of an error — something like "this is configured not to perform this write, so nothing was sent and nothing changed" — never a guess at why, and never any hint about whether the server or site you named exists or is merely not on the allowed list. Nothing you say, and nothing written into any deployment script or result, can change that explanation. If you expected an action to be possible and it comes back refused, that is a question for whoever administers the server (see [[configuration]]), not something to retry.

## Every one of these actions is aimed at a plain number

Every server and every site here is addressed by a number, never by a name, and nothing about the number tells you whether it belongs to a test box or the one your customers use. **Double- and triple-check which id you mean before you deploy, reboot, reset, rewrite, or hand away control of anything** — this matters far more here than when you are only asking a question, because these five can change something real.

## Four of these say "received," not "done"

Deploying a site, rebooting a server, clearing a stuck deployment, and turning automatic deploys on or off all work the same way: the answer you get back means your request was **received**, not that the work has actually happened yet. The site may still be deploying, the server may still be restarting, the stuck deployment may still show as stuck for a moment longer, or the automatic-deploy setting may not have taken effect quite yet — and if any of it fails, it can fail a little while after you were told it was received, with nothing telling you so.

So do not treat "received" as "done," and do not ask again just because nothing seems to have changed yet:

- After **deploying a site**, check the site's deployment history — the newest entry's status is the real answer. Asking for this action is not the only way a deployment can start: Forge also hands out a secret address for exactly this purpose — CI systems and webhooks use it to trigger a deployment directly, and anyone else who gets hold of it can too — and turning automatic deploys on (see below) hands that same ability to anyone who can push to the deployed branch. Neither the secret address nor a push made possible by that setting goes through this connection. What makes asking for this action the one way to start a deployment *through this connection* is that nothing offered here can fetch an arbitrary address on your behalf — not that the address is withheld, though it is: this connection never hands it back to you either.
- After **clearing a stuck deployment**, check the site's deployment history the same way — the newest entry's status says whether the site can deploy again.
- After **rebooting a server**, check that server again — once it answers as reachable, it is back. **Rebooting is the most immediately disruptive of the five actions on this page.** It does not just restart the one thing you may have had in mind — every site, every background worker, every queue and every database on that server goes down while it restarts. It can only ask Forge for an ordinary restart; there is no faster, harder "power cycle" available through here, on purpose.
- After **turning automatic deploys on or off**, check the site again — its automatic-deploy setting will show the new value once Forge has actually applied it.

**Clearing a stuck deployment is not something to reach for on a hunch.** Look at the site's deployment history first, and only clear it when the newest entry has clearly been stuck — still queued, pending or deploying — for well past the ten minutes Forge allows a normal deployment to take. Nothing here can tell a genuinely stuck deployment from one that is simply still running.

## The one exception: replacing a deployment script happens right away

Replacing what a deployment runs is different from the other four: it is applied immediately, not queued, so a successful answer means the change is already in place, not merely received. It comes with rules of its own worth knowing before you use it:

- **It replaces the whole script, not part of it.** Whatever you send becomes the entire thing that runs on the next deploy; nothing from the old script survives unless you include it yourself. Read the current script back first and edit that, rather than writing one from scratch.
- **What you send is sent exactly as written** — nothing about it is cleaned up or adjusted on the way out, because it is shell script text about to run on a server, and altering so much as its spacing could change what it does.
- **There is a size limit, and going over it is refused outright, never shortened to fit.** A deployment script cut short to fit a limit is not a shorter version of the same script — it is a different script, and it would still run. If what you send is too long, nothing is sent at all and the old script stays in place.

## Turning on automatic deploys hands away control — read this before you turn it on

The other four actions on this page are one-off acts: a deploy runs, a server reboots, a stuck deployment clears, a script is replaced, and each one is over once it is done. This one is different in kind, not degree: it does not do a thing once, it leaves a standing arrangement in place. Turning automatic deploys on for a site does not merely make Forge deploy more often — it **hands the ability to deploy that site to anyone who can push code to the branch it deploys from**, from the moment Forge actually applies the change (which, like the other received-not-done actions above, may not be the exact moment you asked for it — see the note above about "received" not meaning "done"), with no approval step in between and no time limit on how long that lasts. It is not you granting one deployment; it is you granting standing permission, indefinitely, to a set of people this action does not name and cannot limit. Turning it back off asks Forge to take that permission away again — and, like turning it on, that request may not take effect the instant you send it — but anything already pushed and deployed while it was on already happened regardless.

Whichever servers and sites are allowed for these actions at all, decided by whoever runs this server, still applies to this one the same as the others — but that only decides which site can receive this setting. It has no say over what happens afterwards, once someone pushes to that branch.

## If an action seems to hang or time out

Treat a timeout the same as a "received" answer, not as a failure: the request may well have gone through even though you never heard back. Do not send it again on the assumption that nothing happened — check the site or server directly first, and only repeat the action if it genuinely did not take effect. Sending a deploy, a reboot, or a script replacement twice because the first answer never arrived can do the thing twice.

## See also

[[servers-sites-and-deployments]] for everything you can simply ask about without changing anything, [[configuration]] for how whoever runs this server turns these actions on and narrows which servers and sites they can reach, and [[error-messages]] for what it means when an action fails and quotes words Forge itself reported.
