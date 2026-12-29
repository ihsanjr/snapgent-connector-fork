// SPDX-License-Identifier: GPL-3.0-or-later
package dev.snapgent.remote

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Runs only while the user has pressed Start. A notification is shown for the whole
 * time, says when someone is in control, and has Stop / End session buttons: remote
 * control is never silent.
 */
class RemoteService : Service(), RelayClient.Listener {

    private var relay: RelayClient? = null
    private lateinit var prefs: Prefs

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_LOW)
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_END_SESSION -> {
                relay?.endSession()
                return START_NOT_STICKY
            }
        }
        val notification = buildNotification(state, detail)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        if (relay == null) {
            relay = RelayClient(prefs, Commands(this, prefs) { name ->
                // Rotate password right after pairing so a scanned QR or shared password is one-time.
                prefs.rotatePassword()
                emit(state, "Paired with $name (password rotated)")
            }, this).also { it.start() }
        }
        running = true
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        relay?.stop()
        relay = null
        running = false
        emit(RelayClient.State.OFFLINE, "Stopped")
        super.onDestroy()
    }

    override fun onState(state: RelayClient.State, detail: String) {
        emit(state, detail)
        if (running) getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, buildNotification(state, detail))
    }

    override fun onPasswordRotated() {
        emit(state, "5 wrong passwords: a new password was generated")
    }

    private fun buildNotification(state: RelayClient.State, detail: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        val stop = PendingIntent.getService(this, 1, Intent(this, RemoteService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE)
        val title = when (state) {
            RelayClient.State.CONTROLLED -> getString(R.string.notif_controlled)
            RelayClient.State.ONLINE -> getString(R.string.notif_online, formatId(prefs.deviceId))
            else -> getString(R.string.app_name)
        }
        val b = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title)
            .setContentText(detail)
            .setContentIntent(open)
            .setOngoing(true)
            .addAction(Notification.Action.Builder(null, getString(R.string.stop), stop).build())
        if (state == RelayClient.State.CONTROLLED) {
            val end = PendingIntent.getService(this, 2, Intent(this, RemoteService::class.java).setAction(ACTION_END_SESSION),
                PendingIntent.FLAG_IMMUTABLE)
            b.addAction(Notification.Action.Builder(null, getString(R.string.end_session), end).build())
        }
        return b.build()
    }

    interface Observer {
        fun onRemoteState(state: RelayClient.State, detail: String)
    }

    companion object {
        private const val CHANNEL = "remote"
        private const val NOTIFICATION_ID = 7
        const val ACTION_STOP = "dev.snapgent.remote.STOP"
        const val ACTION_END_SESSION = "dev.snapgent.remote.END_SESSION"

        @Volatile var running = false
            private set
        @Volatile var state = RelayClient.State.OFFLINE
            private set
        @Volatile var detail = "Stopped"
            private set
        private val observers = CopyOnWriteArraySet<Observer>()

        fun observe(o: Observer) { observers.add(o); o.onRemoteState(state, detail) }
        fun unobserve(o: Observer) { observers.remove(o) }

        private fun emit(s: RelayClient.State, d: String) {
            state = s
            detail = d
            observers.forEach { it.onRemoteState(s, d) }
        }

        fun start(context: Context) {
            context.startForegroundService(Intent(context, RemoteService::class.java))
        }

        fun stop(context: Context) {
            context.startService(Intent(context, RemoteService::class.java).setAction(ACTION_STOP))
        }

        fun endSession(context: Context) {
            context.startService(Intent(context, RemoteService::class.java).setAction(ACTION_END_SESSION))
        }

        fun formatId(id: String): String = id.chunked(3).joinToString(" ")
    }
}
