# The JS bridge is called by name from the WebView; R8 must not rename or strip it.
-keepclassmembers class us.korodi.home.LauncherBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface

# Started by app_process (as the shell user) by class name; must survive R8 with its main().
-keep class us.korodi.home.inject.Injector {
    public static void main(java.lang.String[]);
}
