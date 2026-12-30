# Choosing a discriminating mobile test

Use the smallest scenario that can disprove the proposed fix. Pin the input bytes, viewport, theme, backend responses and timing. Save the exact sequence and repeat it on both revisions. Include an unaffected control.

## Attachments and drafts

- Test Chat, Reviewer, New Task and native Share where affected. Use distinguishable synthetic images and verify bytes, ordering and destination. Check all-white and patterned tiles for readable controls.
- Use a slow one-read provider. Leave while pending, allow completion, then return. The original draft should contain one attachment. Repeat with explicit removal and a different machine. Check both drafts before and after switching back. A synthetic key swap leaves real sign-out unverified.
- Try valid, empty, malformed and failing providers in different orders. Verify valid neighbors survive. Confirm a second paste works after denial. Use a separate source app for cross-app permissions.
- Type while preparing. Attempt Send, then double tap after readiness. Record the payload count. Reject a send, replace its image and edit text, then acknowledge the old retry. Confirm the new draft survives.
- Measure native paste return, pending to ready, first preview pixels in the actual composer and first enabled submission separately. Keep timestamps from different clocks separate.

## Thumbnails and lists

- Warm a known report, scroll until the row recycles and reverse. Include fast flings, horizontal reveals and hold without vertical input. Verify the right pixels on the first sampled visible frame. Use distinct fixtures to detect wrong content.
- Measure short and settled visits on either side of the revalidation delay, before and after explicit refresh. Count backend reads, producer starts and remaining work. Include simultaneous consumers.
- Paint V1, fail V2, evict while visible, then delay V3. Reorder responses. Preserve authorized pixels during transient failure. On revocation or deletion clear immediately. Recreate the same path before acknowledgment and verify the replacement survives.
- Compare uniform snapshots against fine lines, sparse text and low contrast. Remount offline to distinguish a live preview from accepted cached pixels.

## Measurements

Capture Android with adb screenrecord or a native trace, and iPhone with devicectl capture where supported. Confirm the recording actually contains the target. Use presentation timestamps and a tracked tile region or stationary hold. Calibrate against correct, blank and wrong-content frames. A color match alone cannot establish identity. Report gaps in sampling, including any time before the first recorded frame.

For memory, sample before, after selection, after removal, after idle and after foreground return over repeated cycles. Android dumpsys meminfo measures process memory. Use gfxinfo or Perfetto for frame performance and Instruments on iOS for allocations and CPU. Keep platform metrics separate. A UI-hidden trim is weaker than genuine OS pressure. Compare early and late windows and state whether the process restarted.

## Reproduce ownership races

For each row use a disposable destination and label the original operation A and its replacement B. Hold A with a controllable promise or fixture response. Wait for the observable intermediate state before releasing it. Repeat with the order reversed. Capture the final state and operation counts on both revisions.

| Surface | Sequence | Evidence to check |
| --- | --- | --- |
| Terminal, Chat, Reviewer | Send A, edit B before the receipt, then acknowledge A. Repeat with rerouting, rejection, retry and retyping the same characters. | Only the intended payload leaves. Count sends and check the exact draft after each receipt. |
| Voice and New Task | Hold transcription or attachment preparation. Try the button, Steer, hardware Return and editor action where present. Disable Start between a tap and keyboard dismissal. Then restore readiness and submit once. | No early submission. The one accepted payload includes the final words and files. Label callback injection separately from hardware tests. |
| Account or organization switch | Pause a render, participant list, PR summary or attachment read. Switch owner, request the same identifiers and resolve A last. Remount and repeat with A failing first. | No stale pixels, names, links or files, even on the first frame. B remains shared by concurrent callers. Use synthetic identities and record whether the actual sign-out path ran. |
| Disk eviction | Warm a disposable attachment, delete only its test cache file, then remount twice concurrently. Repeat with a short file, offline, then online. | Verify the bytes exist, the transfer count increases once and retry recovers. Distinguish a permanent server deletion from local eviction. |
| Request eviction | Start A, fill the cache until A is evicted, request B for the same key, reject A and add another consumer. | Both later callers receive B. No third producer starts. |
| Native picker | Supply valid, corrupt, valid images from a controlled provider. Compare valid-only and corrupt-only selections. Revoke access during a copy. | Verify provider opens, item order, warnings, readable bytes and cleanup of partial files. If the valid control fails, repair the fixture before scoring the run. |

For repeated runs, compare settled memory, active producers, timers and temporary file counts before and after 30 cycles. Record the baseline, final count and peak. Include the first failing sequence and its control in the PR. If the process restarts, start a new measurement window.
