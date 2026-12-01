#import <VisionCamera/FrameProcessorPlugin.h>
#import <VisionCamera/FrameProcessorPluginRegistry.h>

#if __has_include(<KlasioPerception/KlasioPerception-Swift.h>)
#import <KlasioPerception/KlasioPerception-Swift.h>
#elif __has_include("KlasioPerception-Swift.h")
#import "KlasioPerception-Swift.h"
#endif

VISION_EXPORT_SWIFT_FRAME_PROCESSOR(KlasioPerceptionFrameProcessorPlugin, klasioPerceptionFrame)
