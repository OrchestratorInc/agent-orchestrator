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
