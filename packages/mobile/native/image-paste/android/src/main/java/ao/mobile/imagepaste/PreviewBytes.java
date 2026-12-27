package ao.mobile.imagepaste;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

final class PreviewBytes {
  // Eight picks can cost at most 16 MiB of speculative reads, plus one
  // overflow probe per stream. Never trust a provider's reported length.
  private static final int LIMIT = 2 * 1024 * 1024;

  static byte[] read(InputStream input) throws IOException {
    ByteArrayOutputStream bytes = new ByteArrayOutputStream();
    byte[] buffer = new byte[16384];
    while (bytes.size() < LIMIT) {
      int n = input.read(buffer, 0, Math.min(buffer.length, LIMIT - bytes.size()));
      if (n < 0) return bytes.toByteArray();
      if (n == 0) return null;
      bytes.write(buffer, 0, n);
    }
    return input.read() == -1 ? bytes.toByteArray() : null;
  }
}
