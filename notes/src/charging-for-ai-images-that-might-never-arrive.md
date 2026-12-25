---
title: "Charging for AI Images That Might Never Arrive: A Ledger, a Preview and Three Refund Sweeps"
slug: "charging-for-ai-images-that-might-never-arrive"
date: "2026-09-08"
updated: "2026-12-26"
description: "How ChaMeow charges for slow, failure-prone AI images: an append-only credit ledger, previews before payment, and a refund sweep that took three tries."
tags: ["billing", "postgres", "idempotency", "nextjs", "ai-image-generation", "system-design"]
project: "CHAMEOW · BILLING DESIGN"
ogImage: "https://shawt.im/img/preview-chameow.png"
---

ChaMeow turns a photo of your cat into a portrait or a sticker pack. Each picture comes from an image model that can take minutes, sometimes fails, and costs me real money to run. The customer pays in credits. So the billing design has one question to answer: how do I make sure nobody pays for a picture they never get?

One database transaction can't do it. Postgres can roll back a row, but it can't sensibly hold a transaction open for minutes while another company's model draws a cat, and it can't un-draw the cat afterwards. What I had instead was a rule, written down on 16 May when the app was still a prototype: every delivered picture matches one charge, and every failure gets a refund. This note is about the parts that try to keep that rule, including the ones I got wrong first.

## Charge first, then do the work

A generation request goes through these steps:

```text order of work
1. Is this a photo of a cat?     no: reject, nothing charged
2. Monthly spending cap          reached: reject, nothing charged
3. Insert the generation row     status = gated
4. Debit the credits             one new ledger row
5. Return 202                    the browser starts polling
6. Call the image provider       slow, may fail
7. Store the files               completed, or refund and mark failed
```

The cheap checks come first because a rejection there costs the user nothing. The cat check runs inside the request for that reason: it is fast, and it stops a bad photo before it uses up a credit.

The debit comes before the slow step because the alternative is worse. If I charged on completion, someone with one credit could start ten renders before the first one finished, and I would pay for all ten. Taking the credit up front works like a hold. It either becomes the payment or gets reversed.

The price of that order is that everything after step 4 can go wrong while I'm holding someone's credit. Refunds stop being an edge case and become half of the main path.

## A ledger instead of a balance

There is no balance column. Credits live in an append-only table, and a balance is the sum of its `delta` values. A top-up is a positive row, a charge is a negative row, and a refund is a positive row that points at the same generation as the charge.

That gives me two things a counter can't. The history explains itself, and the database can refuse to record the same event twice:

```sql one row per event
create unique index credit_ledger_ref_once_idx
  on credit_ledger (user_id, credit_type, reason, ref_id)
  where ref_id is not null;
```

The prototype had already shown why the second one matters. It kept credits in the browser, and two tabs that saw the same failure could each refund it, leaving the user one credit up. I accepted that in writing at the time because it erred in the user's favour. On the server, the second refund hits the index and does nothing.

A sum has no row to lock, so the debit function takes a Postgres advisory lock for that user and credit type, reads the balance, and only then inserts the charge. Two simultaneous requests queue up instead of both spending the last credit. There are two types of credit, free and paid, and a free request that runs short falls back to paid credits. The function always locks free first and paid second, so two calls can't deadlock.

That fallback matters for refunds, because the request no longer tells you which credits paid. The refund has to copy the debit rather than work it out again:

```ts refund, simplified
const debit = await findGenerateDebit(userId, generationId);
if (!debit) return 0; // never charged

const { error } = await ledger.insert({
  user_id: userId,
  credit_type: debit.credit_type, // the type that really paid
  delta: -debit.delta,            // the amount really taken
  reason: "refund",
  ref_id: generationId,
});
if (error?.code === "23505") return 0; // unique violation: already refunded
if (error) throw error;
return -debit.delta;
```

The end-to-end tests check this with runs that are guaranteed to fail. The stub image provider can't draw stickers or greeting cards, so those runs have to fail, and the tests then look in the ledger for the debit and a matching refund.

## Let people see it before they pay

A refund fixes a picture that never arrived. It does nothing for one that arrived and looks like somebody else's cat.

For portraits, a preview render is stored as two files: the clean original, and a smaller copy with a watermark. The preview uses free credits. Unlocking is a paid debit that opens the original, which already exists. It doesn't call the model again, so the customer gets the exact picture they saw, and the paid step can't fail in the slow, random way the first one can.

The sticker pack started as the exception. You paid, and only then found out what the model had made. The decision in the review notes was blunt: it "must not be pay-blind". On 21 June I split it in two. The model draws one sheet of stickers, the user sees it with a watermark, and only then pays to have it cut up, captioned and packed. None of those steps generates an image. If the build breaks, the charge stands, and pressing unlock again rebuilds the pack without charging again.

Both choices cost something. Every preview is a full render that I pay for whether or not anyone buys, so previews use up free credits and the monthly cap puts a ceiling on the total. And a pack that could never be built, however often you retried, has no automatic refund. The bet is that once the sheet exists, the unpredictable part is over.

### The key has to name the action

That flow puts two charges on one picture: one to make the preview, one to unlock it. Both rows carry the same generation ID. A second index, meant to stop double charges, covered them both:

```diff the double-charge guard
 create unique index credit_ledger_ref_id_unique_idx
   on credit_ledger (ref_id)
   where ref_id is not null
-    and reason in ('paid_generate', 'free_generate', 'paid_unlock');
+    and reason in ('paid_generate', 'free_generate');
```

So the database treated every unlock as a duplicate of its own preview and rejected it. Preview followed by unlock returned a 500 for every product. Type checks and unit tests stayed green, because neither of them talks to Postgres. A review pass by a second AI model caught it on 22 June, and it was confirmed against a real database.

The fix narrowed that index and made the debit function look for an earlier charge for the same action, not just the same picture. It came with a script that runs against a real database and checks three things: a generate charge and an unlock charge can coexist, a second generate charge is refused, and a second unlock charge is refused.

> [!IMPORTANT]
> An idempotency key has to name the action, not the object. "This picture" is not an action. "Unlock this picture" is.

## The refund sweep took three versions

When a render fails, the job refunds it on the spot. But a job can also die silently, because the process restarted or the host killed it. A scheduled sweep looks for generations that stopped moving and refunds those. It is on its third version:

| Version | Which rows it picked | What it refunded | What it got wrong |
|---|---|---|---|
| 13 June | stuck in `generating` and marked `debited` | an amount guessed from the credit type | put a text reference in a `uuid` column, so no refund could be saved |
| 21 June | the same rows | a copy of the real debit | missed charges on rows that never reached `generating` or were never marked |
| 8 July | anything unfinished for five minutes | the same, if a debit exists | still starts from status, so it can't see a charge on a row already marked `failed` |

The first version gave each refund its own reference, `stale:` plus the generation ID, to avoid clashing with the original charge. The column only accepts a `uuid`, so Postgres would have refused every one of those refunds. The sweep logged the error, moved on to the next row, and still reported `ok: true`. The only clue in its report was a count of stuck rows above zero beside a refund count of zero. The clash it was avoiding didn't even exist: a refund has a different `reason`, so the indexes already told the two apart. That code sat there for eight days.

The second version copied the real debit, which fixed the reference and the amount together. It still trusted the wrong field. After charging, the request writes `debit_status = 'debited'` on the generation, and that is a separate write. If it fails, the user has been charged and the row says they haven't. The sweep only looked at rows marked `debited`, so it would have skipped that one forever.

The third version ignores the flag. It takes every generation that has been stuck for five minutes, tries to refund it, and lets the ledger decide. No debit means there is nothing to give back, and an earlier refund trips the index. The job gives up on its own after four minutes, so five leaves it time to fail and refund by itself first.

Because a repeated refund is harmless, the sweep can afford to ask too often. That is what the unique index bought me. The remaining gap comes from finding work by status at all. The next version should start from the ledger and look for every charge that has neither a finished picture nor a refund.

## The host that would have kept the money

On 8 July, before the app was deployed, I looked at what step 5 means on a serverless host, which was still the default in the launch plan. The route returned its 202 and left the job running as a loose promise. A long-running server carries on and finishes it. A serverless function can be frozen once the response is sent.

Put that beside the rest of the design. The credit is taken at step 4 and the response leaves at step 5. The job, including its refund, might never run. And the sweep, still on its second version, only looked for rows in `generating`, a status that the job itself sets. A run frozen early enough would have been charged, never drawn and never refunded.

The change had three parts. The job moved into [Next.js's after()](https://nextjs.org/docs/app/api-reference/functions/after), which exists for work that continues past the response. The sweep was widened into the third version above. And the plan now ran it hourly instead of daily. No local test could have caught the problem, because a development server is a long-running process. As the devlog from that day puts it: "`after()` changed nothing locally, which is exactly the point: locally it never was broken."

The `after()` part was incomplete, though. It waits for the promise its callback returns, and mine starts the job without returning it:

```diff what after() needs
-after(() => { void runGeneration(job).catch(() => {}); });
+after(() => runGeneration(job));
```

The first line is what the code says. The second is what it should say. As written, `after()` has nothing to wait for, so on a serverless host a frozen run would still have lost its picture, and only the wider sweep would have given the credit back. I deployed on 16 July to a host that runs the app as a long-lived process, where the job normally finishes and the sweep is only the backstop.

## What I would carry to the next system

- **Charge before slow work, and build the refund at the same time.** Once the outcome is out of your hands, the refund is part of the main path.
- **Store money as events, not as a number.** The database can refuse a duplicate refund row. It can't refuse a duplicate `balance = balance + 1`.
- **Put the action in the idempotency key.** Making a picture and unlocking it are two charges, even though there is one picture.
- **Put the unpredictable step before the payment.** Sell the result people have already seen, and keep everything after the payment repeatable.
- **Make a refund safe to repeat, then search widely for ones you owe.** Search from the ledger, because a status field only records what the code managed to write.
- **Ask what the host does after the response is sent.** If money has already moved by then, the host is part of the billing design.
