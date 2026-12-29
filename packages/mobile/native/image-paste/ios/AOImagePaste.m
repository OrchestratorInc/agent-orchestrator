#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>
#import <UIKit/UIKit.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <objc/runtime.h>

// Matches the composer's 10 MB per-image limit; anything larger is reported by size, unsent.
static const NSUInteger AOMaxImageBytes = 10 * 1024 * 1024;
// The composer's batch limits (8 attachments, 25 MB of images). Applied here too, so
// a large multi-photo copy isn't read and encoded only to be discarded in JS.
static const NSUInteger AOMaxImages = 8;
static const NSUInteger AOMaxBatchBytes = 25 * 1024 * 1024;
// Capture launch once, before either picker or paste can create a preview.
// A React bridge reload must not sweep this process's active files.
static CFAbsoluteTime AOProcessStart;
__attribute__((constructor)) static void AORecordProcessStart(void) {
  AOProcessStart = CFAbsoluteTimeGetCurrent();
}

static char AOImagePasteTagKey;
static char AOImagePasteModuleKey;
static IMP AOOriginalPaste;
static IMP AOOriginalCanPerformAction;

@interface AOImagePaste : RCTEventEmitter <RCTBridgeModule>
- (void)pasteImagesForTag:(NSNumber *)tag;
@end

/** Weak box: an associated object can't be weak, and the module may go away first. */
@interface AOImagePasteModuleRef : NSObject
@property (nonatomic, weak) AOImagePaste *module;
@end
@implementation AOImagePasteModuleRef
@end

static BOOL AOAcceptsImagePaste(UITextView *view)
{
  if (!objc_getAssociatedObject(view, &AOImagePasteTagKey) || !view.isEditable) return NO;
  if ([[view valueForKey:@"contextMenuHidden"] boolValue]) return NO;
  // Only an image-only clipboard. Spreadsheet cells and rich copies carry an
  // image rendering beside their text, and those must still paste as text.
  UIPasteboard *pasteboard = UIPasteboard.generalPasteboard;
  if (pasteboard.hasStrings) return NO;
  if (pasteboard.hasImages) return YES;
  // `hasImages` doesn't count every image type (HEIC, for one). Type names are
  // detection-only, so checking them raises no paste prompt.
  for (NSString *identifier in pasteboard.pasteboardTypes) {
    if ([[UTType typeWithIdentifier:identifier] conformsToType:UTTypeImage]) return YES;
  }
  return NO;
}

// RCTUITextView's own `paste:`. Images go to JS as attachments; text pastes as usual.
static void AOPaste(UITextView *self, SEL _cmd, id sender)
{
  NSNumber *tag = objc_getAssociatedObject(self, &AOImagePasteTagKey);
  AOImagePaste *module = ((AOImagePasteModuleRef *)objc_getAssociatedObject(self, &AOImagePasteModuleKey)).module;
  if (tag && module && AOAcceptsImagePaste(self)) {
    [module pasteImagesForTag:tag];
    return;
  }
  ((void (*)(id, SEL, id))AOOriginalPaste)(self, _cmd, sender);
}

// UITextView only offers Paste for text it can insert; an image-only clipboard needs saying yes.
static BOOL AOCanPerformAction(UITextView *self, SEL _cmd, SEL action, id sender)
{
  BOOL original = ((BOOL (*)(id, SEL, SEL, id))AOOriginalCanPerformAction)(self, _cmd, action, sender);
  if (original || action != @selector(paste:)) return original;
  return AOAcceptsImagePaste(self);
}

static void AOInstallPasteHooks(void)
{
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Class textView = NSClassFromString(@"RCTUITextView");
    Method paste = class_getInstanceMethod(textView, @selector(paste:));
    Method canPerform = class_getInstanceMethod(textView, @selector(canPerformAction:withSender:));
    if (!paste || !canPerform) return;
    AOOriginalPaste = method_setImplementation(paste, (IMP)AOPaste);
    AOOriginalCanPerformAction = method_setImplementation(canPerform, (IMP)AOCanPerformAction);
  });
}

static UITextView *AOFindTextView(UIView *view)
{
  Class textView = NSClassFromString(@"RCTUITextView");
  if ([view isKindOfClass:textView]) return (UITextView *)view;
  for (UIView *child in view.subviews) {
    UITextView *found = AOFindTextView(child);
    if (found) return found;
  }
  return nil;
}

static NSString *AOPassthroughMimeType(NSString *identifier)
{
  static NSDictionary<NSString *, NSString *> *types;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    types = @{
      UTTypePNG.identifier : @"image/png",
      UTTypeJPEG.identifier : @"image/jpeg",
      UTTypeGIF.identifier : @"image/gif",
      UTTypeWebP.identifier : @"image/webp",
      UTTypeBMP.identifier : @"image/bmp",
    };
  });
  return types[identifier];
}

// A provider's advertised type does not guarantee readable image data.
// Decode a small first-frame thumbnail off the main thread, keeping the
// original bytes (including animation) for preview and submission.
static BOOL AOReadableImage(NSData *data)
{
  CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
  if (!source) return NO;
  NSDictionary *options = @{
    (__bridge NSString *)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
    (__bridge NSString *)kCGImageSourceThumbnailMaxPixelSize: @32,
    (__bridge NSString *)kCGImageSourceShouldCacheImmediately: @YES,
  };
  CGImageRef frame = CGImageSourceCreateThumbnailAtIndex(source, 0, (__bridge CFDictionaryRef)options);
  BOOL readable = frame && CGImageSourceGetStatusAtIndex(source, 0) == kCGImageStatusComplete;
  if (frame) CGImageRelease(frame);
  CFRelease(source);
  return readable;
}

// Keep the pasteboard snapshot from the user's gesture. Try usable formats in
// provider order, retaining at most one oversized source for JPEG conversion.
static void AOReadImageItem(NSItemProvider *provider, NSArray<NSString *> *types,
                            NSUInteger index, NSData *source, NSUInteger oversized,
                            void (^complete)(NSDictionary *))
{
  if (index == types.count) {
    NSMutableDictionary *read = [@{@"oversized": @(oversized)} mutableCopy];
    if (source) read[@"source"] = source;
    complete(read);
    return;
  }
  NSString *type = types[index];
  NSString *mime = AOPassthroughMimeType(type);
  if (!mime && source) {
    complete(@{@"source": source, @"oversized": @(oversized)});
    return;
  }
  [provider loadDataRepresentationForTypeIdentifier:type completionHandler:^(NSData *data, NSError *error) {
    if (data.length && mime && data.length <= AOMaxImageBytes) {
      if (AOReadableImage(data)) {
        complete(@{@"mimeType": mime, @"data": data});
      } else {
        // Try the next representation of this item, without treating failed
        // bytes as an oversized original or shifting later batch indexes.
        AOReadImageItem(provider, types, index + 1, source, oversized, complete);
      }
      return;
    }
    NSUInteger size = oversized;
    if (mime && data.length) size = size ? MIN(size, data.length) : data.length;
    AOReadImageItem(provider, types, index + 1, source ?: (data.length ? data : nil), size, complete);
  }];
}

/**
 * `{ mimeType, bytes, data? }` for one read item; no data means too large or
 * unreadable. Runs off main: base64, and for a re-encode the decode and JPEG.
 */
static NSDictionary *AOEncodeImage(NSDictionary *read)
{
  NSData *data = read[@"data"];
  if (data) return @{@"mimeType" : read[@"mimeType"], @"bytes" : @(data.length), @"data" : [data base64EncodedStringWithOptions:0]};
  UIImage *image = read[@"source"] ? [UIImage imageWithData:read[@"source"]] : nil;
  NSData *jpeg = image ? UIImageJPEGRepresentation(image, 0.9) : nil;
  if (jpeg.length && jpeg.length <= AOMaxImageBytes) return @{@"mimeType" : @"image/jpeg", @"bytes" : @(jpeg.length), @"data" : [jpeg base64EncodedStringWithOptions:0]};
  NSUInteger oversized = [read[@"oversized"] unsignedIntegerValue];
  NSUInteger bytes = jpeg.length ? (oversized ? MIN(oversized, jpeg.length) : jpeg.length) : oversized;
  return @{@"mimeType" : @"image/jpeg", @"bytes" : @(bytes)};
}

@implementation AOImagePaste {
  NSMapTable<NSNumber *, UITextView *> *_bindings;
}

@synthesize viewRegistry_DEPRECATED = _viewRegistry_DEPRECATED;

RCT_EXPORT_MODULE(AOImagePaste)

+ (BOOL)requiresMainQueueSetup { return YES; }
- (dispatch_queue_t)methodQueue { return dispatch_get_main_queue(); }
- (NSArray<NSString *> *)supportedEvents { return @[ @"AOImagePaste" ]; }

- (instancetype)init
{
  if (self = [super init]) {
    _bindings = [NSMapTable strongToWeakObjectsMapTable];
    // An interrupted process can miss the paste and picker cleanup timers.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      NSFileManager *manager = NSFileManager.defaultManager;
      NSURL *directory = manager.temporaryDirectory;
      for (NSURL *file in [manager contentsOfDirectoryAtURL:directory includingPropertiesForKeys:@[NSURLCreationDateKey] options:0 error:nil]) {
        if (![file.lastPathComponent hasPrefix:@"ao-input-preview-"]) continue;
        NSDate *created = nil;
        if ([file getResourceValue:&created forKey:NSURLCreationDateKey error:nil] && created && created.timeIntervalSinceReferenceDate < AOProcessStart) {
          [manager removeItemAtURL:file error:nil];
        }
      }
    });
  }
  return self;
}

// A removed tile may outlive its account while a provider is still copying.
// Only accept an ID, never a path supplied by the caller.
RCT_EXPORT_METHOD(discardPreview:(NSString *)identifier)
{
  NSUUID *uuid = [[NSUUID alloc] initWithUUIDString:identifier];
  if (!uuid) return;
  NSString *name = [@"ao-input-preview-" stringByAppendingString:uuid.UUIDString];
  NSURL *url = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:name]];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    [NSFileManager.defaultManager removeItemAtURL:url error:nil];
  });
}

RCT_EXPORT_METHOD(attach:(nonnull NSNumber *)tag)
{
  AOInstallPasteHooks();
  UITextView *view = AOFindTextView([self.viewRegistry_DEPRECATED viewForReactTag:tag]);
  if (!view) return;
  [self detachTag:tag];
  AOImagePasteModuleRef *ref = [AOImagePasteModuleRef new];
  ref.module = self;
  objc_setAssociatedObject(view, &AOImagePasteTagKey, tag, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  objc_setAssociatedObject(view, &AOImagePasteModuleKey, ref, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  [_bindings setObject:view forKey:tag];
}

RCT_EXPORT_METHOD(detach:(nonnull NSNumber *)tag)
{
  [self detachTag:tag];
}

- (void)detachTag:(NSNumber *)tag
{
  UITextView *view = [_bindings objectForKey:tag];
  [_bindings removeObjectForKey:tag];
  // Fabric recycles text inputs; only clear the binding if it is still ours.
  if (view && [objc_getAssociatedObject(view, &AOImagePasteTagKey) isEqual:tag]) {
    objc_setAssociatedObject(view, &AOImagePasteTagKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    objc_setAssociatedObject(view, &AOImagePasteModuleKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  }
}

// Process providers serially so a multi-image paste cannot start eight
// simultaneous decodes. Release each original before loading the next one.
- (void)prepareProviders:(NSArray<NSItemProvider *> *)providers
                   types:(NSArray<NSArray<NSString *> *> *)types
                     tag:(NSNumber *)tag
                   batch:(NSString *)batch
                  images:(NSMutableArray<NSDictionary *> *)images
                previews:(NSMutableArray<NSURL *> *)previews
                    held:(NSUInteger)held
                    sent:(NSUInteger)sent
                overflow:(NSString *)overflow
{
  NSUInteger index = images.count;
  if (index == providers.count || [overflow isEqualToString:@"size"]) {
    NSMutableDictionary *body = [@{@"tag": tag, @"batch": batch, @"images": images} mutableCopy];
    if (overflow) body[@"overflow"] = overflow;
    dispatch_async(dispatch_get_main_queue(), ^{
      [self sendEventWithName:@"AOImagePaste" body:body];
      // The first preview may still be visible while a later provider loads.
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 30 * NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        for (NSURL *url in previews) [NSFileManager.defaultManager removeItemAtURL:url error:nil];
      });
    });
    return;
  }
  __weak AOImagePaste *weakSelf = self;
  AOReadImageItem(providers[index], types[index], 0, nil, 0, ^(NSDictionary *read) {
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      @autoreleasepool {
        NSData *data = read[@"data"];
        NSUInteger bytes = (data ?: (NSData *)read[@"source"]).length;
        // A single large original may still fit after conversion.
        BOOL full = index && held + bytes > AOMaxBatchBytes;
        NSUInteger encoded = 0;
        if (!full) {
          if (data.length) {
            NSURL *url = [NSURL fileURLWithPath:[NSTemporaryDirectory() stringByAppendingPathComponent:[@"ao-input-preview-" stringByAppendingString:NSUUID.UUID.UUIDString]]];
            if ([data writeToURL:url options:NSDataWritingFileProtectionComplete error:nil]) {
              [previews addObject:url];
              dispatch_async(dispatch_get_main_queue(), ^{
                [weakSelf sendEventWithName:@"AOImagePaste" body:@{@"tag":tag, @"batch":batch, @"index":@(index), @"uri":url.absoluteString, @"mimeType":read[@"mimeType"]}];
              });
            }
          }
          NSDictionary *image = AOEncodeImage(read);
          encoded = image[@"data"] ? [image[@"bytes"] unsignedIntegerValue] : 0;
          full = sent + encoded > AOMaxBatchBytes;
          if (!full) [images addObject:image];
        }
        [weakSelf prepareProviders:providers types:types tag:tag batch:batch images:images previews:previews
                             held:held + bytes sent:sent + encoded overflow:full ? @"size" : overflow];
      }
    });
  });
}

- (void)pasteImagesForTag:(NSNumber *)tag
{
  NSMutableArray<NSItemProvider *> *providers = [NSMutableArray new];
  NSMutableArray<NSArray<NSString *> *> *types = [NSMutableArray new];
  NSMutableArray<NSDictionary *> *previews = [NSMutableArray new];
  NSString *overflow = nil;
  for (NSItemProvider *provider in UIPasteboard.generalPasteboard.itemProviders) {
    NSMutableArray<NSString *> *formats = [NSMutableArray new];
    NSString *fallback = nil;
    for (NSString *identifier in provider.registeredTypeIdentifiers) {
      if (![[UTType typeWithIdentifier:identifier] conformsToType:UTTypeImage]) continue;
      if (AOPassthroughMimeType(identifier)) [formats addObject:identifier];
      else if (!fallback) fallback = identifier;
    }
    if (fallback) [formats addObject:fallback];
    if (!formats.count) continue;
    if (providers.count == AOMaxImages) { overflow = @"count"; break; }
    [providers addObject:provider];
    [types addObject:formats];
    [previews addObject:@{@"mimeType": AOPassthroughMimeType(formats.firstObject) ?: @""}];
  }
  if (!providers.count) return;
  NSString *batch = NSUUID.UUID.UUIDString;
  [self sendEventWithName:@"AOImagePaste" body:@{@"tag":tag, @"batch":batch, @"pending":@YES, @"images":previews, @"overflow":overflow ?: @""}];
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
    [self prepareProviders:providers types:types tag:tag batch:batch images:[NSMutableArray new]
                  previews:[NSMutableArray new] held:0 sent:0 overflow:overflow];
  });
}

- (void)invalidate
{
  for (NSNumber *tag in _bindings.keyEnumerator.allObjects) [self detachTag:tag];
  [super invalidate];
}

@end
