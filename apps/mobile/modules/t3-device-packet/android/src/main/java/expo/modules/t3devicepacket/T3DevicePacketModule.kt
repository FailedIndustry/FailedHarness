package expo.modules.t3devicepacket

import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class T3DevicePacketModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3DevicePacket")
    AsyncFunction("exchange") Coroutine { host: String, port: Int, packet: ByteArray, sendAtMs: List<Int>, giveUpMs: Int ->
      withContext(Dispatchers.IO) { exchangePacket(host, port, packet, sendAtMs, giveUpMs) }
    }
  }
}
