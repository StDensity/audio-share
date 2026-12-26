# Keep default optimizations. No release signing material lives here.

# LibreWebRTC/WebRTC Android calls Java callbacks/fields from native code
# (JNI lookup and @CalledByNative). Keep the whole org.webrtc surface so R8
# cannot remove or rename classes used only from native code.
-keep class org.webrtc.** { *; }
-keep interface org.webrtc.** { *; }

# WebRTC 150 registers native methods through JNI Zero. libjingle's
# JNI_OnLoad resolves org.jni_zero.JniZero by exact name; if R8 removes or
# renames it, loading the native library aborts on first WebRTC use.
-keep class org.jni_zero.** { *; }
-keep interface org.jni_zero.** { *; }

# JniZero references the generated JniZeroJni proxy, which the WebRTC AAR
# does not ship (natives register from libjingle_peerconnection_so.so). The
# only method that would touch it, setJniClassLoader, is not called here.
-dontwarn org.jni_zero.JniZeroJni

-keepclasseswithmembernames class * {
    native <methods>;
}
