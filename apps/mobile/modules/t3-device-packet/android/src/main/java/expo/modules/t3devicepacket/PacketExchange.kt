package expo.modules.t3devicepacket

import java.io.IOException
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.SocketTimeoutException

private const val LARGEST_ANSWER = 2_048

/**
 * Sends the same packet at each of [sendAtMs] until one comes back. A send can fail while the phone
 * changes networks, so only [giveUpMs] ends the exchange. Each send gets its own socket, because a
 * socket stays on the network it first used; answers to earlier sends still count.
 */
internal fun exchangePacket(
  host: String,
  port: Int,
  packet: ByteArray,
  sendAtMs: List<Int>,
  giveUpMs: Int,
): ByteArray {
  val startedAt = System.nanoTime()
  fun elapsedMs() = (System.nanoTime() - startedAt) / 1_000_000
  val sockets = ArrayList<DatagramSocket>()
  var failure: IOException? = null
  try {
    for ((index, _) in sendAtMs.withIndex()) {
      try {
        val socket = DatagramSocket()
        sockets.add(socket)
        // Connected, so the system drops packets from any other address.
        socket.connect(InetSocketAddress(host, port))
        socket.send(DatagramPacket(packet, packet.size))
      } catch (error: IOException) {
        failure = error
      }
      val until = (sendAtMs.getOrNull(index + 1) ?: giveUpMs).toLong()
      while (elapsedMs() < until) {
        for (socket in sockets) receive(socket)?.let { return it }
        if (sockets.isEmpty()) Thread.sleep(POLL_MS)
      }
    }
  } finally {
    sockets.forEach { it.close() }
  }
  throw IOException("No answer from the environment.", failure)
}

private const val POLL_MS = 50L

private fun receive(socket: DatagramSocket): ByteArray? {
  val answer = DatagramPacket(ByteArray(LARGEST_ANSWER), LARGEST_ANSWER)
  return try {
    socket.soTimeout = POLL_MS.toInt()
    socket.receive(answer)
    answer.data.copyOf(answer.length)
  } catch (_: SocketTimeoutException) {
    null
  } catch (_: IOException) {
    // No route, or the port refused an earlier packet; a later one may still get through.
    Thread.sleep(POLL_MS)
    null
  }
}
