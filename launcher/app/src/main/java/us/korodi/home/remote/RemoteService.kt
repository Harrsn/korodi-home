package us.korodi.home.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import us.korodi.home.R
import us.korodi.home.TvControl

/**
 * Keeps the phone-remote server alive while other apps are in front (a launcher's process is
 * otherwise fair game for the low-memory killer while you're in Plex).
 */
class RemoteService : Service() {
    companion object {
        private const val TAG = "KorodiHome.RemoteSvc"
        private const val CHANNEL = "remote"
        private const val NOTIFICATION_ID = 8790

        fun start(context: Context) {
            runCatching { ContextCompat.startForegroundService(context, Intent(context, RemoteService::class.java)) }
                .onFailure { Log.w(TAG, "couldn't start remote service", it) }
        }
    }

    private var server: RemoteServer? = null

    override fun onCreate() {
        super.onCreate()
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, "Phone remote", NotificationManager.IMPORTANCE_MIN).apply {
                setShowBadge(false)
            },
        )
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle("Phone remote")
            .setContentText("Listening on port ${RemoteServer.PORT}")
            .setOngoing(true)
            .build()
        ServiceCompat.startForeground(
            this, NOTIFICATION_ID, notification,
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        TvControl.init(this)
        server = RemoteServer(this).takeIf { it.startServer() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        server?.stopServer()
        server = null
        super.onDestroy()
    }
}
