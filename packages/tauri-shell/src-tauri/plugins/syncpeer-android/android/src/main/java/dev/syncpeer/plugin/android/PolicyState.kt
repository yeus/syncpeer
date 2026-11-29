package dev.syncpeer.plugin.android

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.PowerManager
import org.json.JSONObject

/**
 * One reading of the device's connectivity and power state.
 *
 * The session gate and the per-folder transfer gate must agree on this state,
 * so it is read in one place instead of twice with slightly different rules.
 */
internal data class PolicyState(
  val available: Boolean,
  val metered: Boolean,
  val charging: Boolean,
  val powerSave: Boolean,
  val deviceIdle: Boolean,
) {
  fun toJson(): JSONObject = JSONObject()
    .put("available", available)
    .put("metered", metered)
    .put("charging", charging)
    .put("powerSave", powerSave)
    .put("deviceIdle", deviceIdle)

  companion object {
    fun read(context: Context): PolicyState {
      val connectivity = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val capabilities = connectivity?.activeNetwork?.let(connectivity::getNetworkCapabilities)
      val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
      val battery = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
      return PolicyState(
        available = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true,
        metered = capabilities?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true ||
          capabilities?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true,
        charging = battery?.isCharging == true,
        powerSave = power?.isPowerSaveMode == true,
        deviceIdle = power?.isDeviceIdleMode == true,
      )
    }
  }
}
