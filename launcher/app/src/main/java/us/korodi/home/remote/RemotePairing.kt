package us.korodi.home.remote

import android.content.Context
import android.util.Base64
import java.security.MessageDigest
import java.security.SecureRandom

/**
 * Shared secret for phone remotes plus a short-lived 6-digit PIN to obtain it.
 *
 * The QR code carries the token directly. The PIN exists for phones where the QR link's storage
 * isn't shared with the home-screen web app (iOS), or for typing the address by hand.
 */
class RemotePairing(context: Context) {
    companion object {
        private const val PREFS = "korodi_home_remote"
        private const val KEY_TOKEN = "token"
        private const val PIN_TTL_MS = 10 * 60_000L
        private const val PIN_MAX_TRIES = 5
    }

    private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val rng = SecureRandom()

    private var pin: String? = null
    private var pinExpires = 0L
    private var pinTries = 0

    @Synchronized
    fun token(): String = prefs.getString(KEY_TOKEN, null) ?: newToken()

    /** Invalidates every paired phone. */
    @Synchronized
    fun resetToken(): String {
        pin = null
        return newToken()
    }

    private fun newToken(): String {
        val bytes = ByteArray(32).also { rng.nextBytes(it) }
        val t = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
        prefs.edit().putString(KEY_TOKEN, t).apply()
        return t
    }

    fun checkToken(candidate: String?): Boolean {
        if (candidate.isNullOrEmpty()) return false
        return MessageDigest.isEqual(candidate.toByteArray(), token().toByteArray())
    }

    /** Current PIN, issuing a fresh one if none is valid. Returns (pin, expiresAtMillis). */
    @Synchronized
    fun currentPin(): Pair<String, Long> {
        val now = System.currentTimeMillis()
        val p = pin
        if (p != null && now < pinExpires && pinTries < PIN_MAX_TRIES) return p to pinExpires
        val fresh = String.format("%06d", rng.nextInt(1_000_000))
        pin = fresh
        pinExpires = now + PIN_TTL_MS
        pinTries = 0
        return fresh to pinExpires
    }

    /** Token if the PIN matches. Wrong guesses burn the PIN after [PIN_MAX_TRIES]. */
    @Synchronized
    fun redeemPin(candidate: String?): String? {
        val p = pin ?: return null
        if (System.currentTimeMillis() >= pinExpires || pinTries >= PIN_MAX_TRIES) return null
        if (candidate != null && MessageDigest.isEqual(candidate.trim().toByteArray(), p.toByteArray())) {
            pin = null // single use
            return token()
        }
        pinTries++
        return null
    }
}
