/**
 * Compact MAC OUI → vendor database (subset of the IEEE registry covering
 * common homelab / consumer hardware). Keys are the first 3 octets without
 * colons, lowercase. Lookup falls back to 'Unknown'.
 */
const OUI: Record<string, string> = {
  // Network gear
  '00000c': 'Cisco', '001cc0': 'Cisco', '0050b7': 'Cisco', '000f34': 'Cisco', '00117f': 'Cisco',
  '3c5aef': 'Ubiquiti', '24a93c': 'Ubiquiti', '001b21': 'Ubiquiti', '788a20': 'Ubiquiti',
  'dc9fdb': 'Ubiquiti', 'b09575': 'Ubiquiti', '802f14': 'Ubiquiti',
  '001132': 'Synology', '001d70': 'Synology', '00085c': 'Synology', '3c08f6': 'Synology',
  'a040a0': 'Synology', '9009d0': 'Synology', '7ce9d3': 'QNAP', '000e06': 'QNAP',
  '0050c2': 'QNAP', '001e8b': 'QNAP', '0ccdd8': 'QNAP', '00c0ee': 'Netgear',
  'e01c0b': 'Netgear', '9cc7a6': 'Netgear', 'c03f0e': 'Netgear', 'd48cb5': 'Netgear',
  'e0b7b8': 'Netgear', 'a087b0': 'Netgear', '00a0de': 'Huawei', '040bd6': 'Huawei',
  '04bd88': 'Huawei', '08d46b': 'Huawei', '102af7': 'Huawei', '1c9e46': 'Huawei',
  '203dc1': 'Huawei', '2c22b5': 'Huawei', '38ed6e': 'Huawei', '44b3c7': 'Huawei',
  '50a8af': 'Huawei', '54c9df': 'Huawei', '5cf5da': 'Apple', '688a5b': 'Huawei',
  '78e303': 'Huawei', '8c7c5a': 'Huawei', '98fae9': 'Huawei', 'a8b0ae': 'Huawei',
  'b4c4fc': 'Huawei', 'c0e4e9': 'Huawei', 'cc5d4e': 'Huawei', 'd4b4a8': 'Huawei',
  'e0191d': 'Huawei', 'e8f7f0': 'Huawei', 'f0b7e0': 'Huawei', 'f47e35': 'Huawei',
  // Servers / HPC
  '000c29': 'VMware', '005056': 'VMware', '001a0a': 'VMware', '001a1e': 'VMware',
  '000f4b': 'Dell', '180373': 'Dell', '001422': 'Dell', '8c1645': 'Dell',
  'b083fe': 'Dell', '002564': 'Dell', '0026b9': 'Dell', '005043': 'Dell',
  '002191': 'Hewlett Packard', '3cd92b': 'Hewlett Packard', '9cb654': 'Hewlett Packard',
  '48ee0c': 'Hewlett Packard', '000bcd': 'Hewlett Packard', '000cfe': 'Hewlett Packard',
  '000347': 'Intel', '001f29': 'Intel', '3c6a9a': 'Intel',
  '448500': 'Intel', 'a8970a': 'Intel', '002500': 'Intel', '0026bb': 'Intel',
  '0013ce': 'Intel', '0016ea': 'Intel', '0024be': 'Intel', '001d0f': 'Intel',
  '047d7b': 'Intel', '000ce7': 'Intel',
  // Apple (large range of phone/mac prefixes)
  '000393': 'Apple', '000a95': 'Apple', '000a27': 'Apple', '000e07': 'Apple',
  '000ea6': 'Apple', '0016cb': 'Apple', '0017f2': 'Apple', '0019e3': 'Apple',
  '001b63': 'Apple', '001cb3': 'Apple', '001d4f': 'Apple', '001e52': 'Apple',
  '001f03': 'Apple', '001ff0': 'Apple', '0021e9': 'Apple', '00220c': 'Apple',
  '0023df': 'Apple', '002436': 'Apple', '002608': 'Apple', '040cce': 'Apple',
  '0426cb': 'Apple', '04f7e4': 'Apple', '04f8eb': 'Apple', '087402': 'Apple',
  '1093e9': 'Apple', '14109f': 'Apple', '186590': 'Apple', '1c9148': 'Apple',
  '207806': 'Apple', '244060': 'Apple', '24ab81': 'Apple', '28f076': 'Apple',
  '2cbe08': 'Apple', '341298': 'Apple', '345942': 'Apple', '3cab8e': 'Apple',
  '406c8f': 'Apple', '442ea4': 'Apple', '4843b8': 'Apple', '507b9d': 'Apple',
  '60f262': 'Apple', '68a0ad': 'Apple', '705681': 'Apple', '74e28f': 'Apple',
  '7831c1': 'Apple', '7c04d0': 'Apple', '80e650': 'Apple', '8489ad': 'Apple',
  '88665a': 'Apple', '8c58be': 'Apple', '907240': 'Apple', '941443': 'Apple',
  '98f00b': 'Apple', '9cf387': 'Apple', 'a45e60': 'Apple', 'acbc32': 'Apple',
  'b065bd': 'Apple', 'b4527e': 'Apple', 'bc52b7': 'Apple', 'c01885': 'Apple',
  'c42c03': 'Apple', 'c82a14': 'Apple', 'cc4463': 'Apple', 'd0e666': 'Apple',
  'd4619d': 'Apple', 'd89695': 'Apple', 'dc2c26': 'Apple', 'e0accb': 'Apple',
  'e4ce8f': 'Apple', 'e88db4': 'Apple', 'f01898': 'Apple', 'f40f24': 'Apple',
  'f81bbf': 'Apple', 'fc253f': 'Apple',
  // Raspberry Pi / Foundation
  'b827eb': 'Raspberry Pi', 'dca632': 'Raspberry Pi', 'e45f01': 'Raspberry Pi',
  '28cdc1': 'Raspberry Pi', '2ccf67': 'Raspberry Pi', 'a0bd1d': 'Raspberry Pi',
  '000000': 'Unknown',
  // Samsung
  '00166c': 'Samsung', '00194f': 'Samsung', '001d0a': 'Samsung', '00235f': 'Samsung',
  '002454': 'Samsung', '08edb9': 'Samsung', '100d7f': 'Samsung', '2002af': 'Samsung',
  '2c4401': 'Samsung', '3c8c40': 'Samsung', '4c4e57': 'Samsung', '5c0a5b': 'Samsung',
  '7c6a6c': 'Samsung', 'accf85': 'Samsung', 'c83a35': 'Samsung', 'dc0ea1': 'Samsung',
  'e46ab4': 'Samsung', 'f80377': 'Samsung', 'fc039f': 'Samsung',
  // Google / Nest / Pixel
  '001a11': 'Google', 'a4c138': 'Google', '8c3ae3': 'Google', '8ca982': 'Google',
  'a87c0f': 'Google', 'b808d7': 'Google', 'dc9b1c': 'Google', 'ec2ad2': 'Google',
  'f4f5d8': 'Google', '18b430': 'Google', '28c68e': 'Google', '2cb43a': 'Google',
  '40313c': 'Google', '5c8aef': 'Google', '681fd4': 'Google', '74c22b': 'Google',
  '7c4a2f': 'Google', '88dc96': 'Google', 'a47733': 'Google', 'b0ce18': 'Google',
  'bc72b2': 'Google', 'd44b4e': 'Google', 'e45d51': 'Google', 'f0421c': 'Google',
  // Amazon / Echo / Ring
  '8c05be': 'Amazon', 'ac63be': 'Amazon', 'd46a6a': 'Amazon', 'f0d26d': 'Amazon',
  'fc65de': 'Amazon', 'a002dc': 'Amazon', '04dc83': 'Amazon', '10ae60': 'Amazon',
  '2cd444': 'Amazon', '482ca0': 'Amazon', '6837e9': 'Amazon', '74754a': 'Amazon',
  '8446fe': 'Amazon', 'b47c9c': 'Amazon', 'c87b5b': 'Amazon',
  // Xiaomi
  '7811dc': 'Xiaomi', '8c1436': 'Xiaomi', 'a47b2c': 'Xiaomi', 'd8c497': 'Xiaomi',
  'e899c4': 'Xiaomi', 'f89d26': 'Xiaomi', '04a151': 'Xiaomi', '34ce00': 'Xiaomi',
  '403134': 'Xiaomi', '64bc11': 'Xiaomi', '78fd94': 'Xiaomi', '901882': 'Xiaomi',
  'b04e26': 'Xiaomi', 'c006c3': 'Xiaomi', 'd46d6d': 'Xiaomi', 'e41f13': 'Xiaomi',
  'f0b429': 'Xiaomi',
  // ESP / IoT
  '24a143': 'Espressif', '5ccf7f': 'Espressif', 'a4cf12': 'Espressif', 'a4d1c8': 'Espressif',
  '24d3c7': 'TP-Link', '50c7bf': 'TP-Link', '60a4b7': 'TP-Link', '98daa4': 'TP-Link',
  'a04ab8': 'TP-Link', 'b0487a': 'TP-Link', 'c45f69': 'TP-Link', 'dca97c': 'TP-Link',
  'e8d048': 'TP-Link', 'f4f2c6': 'TP-Link', 'f81e34': 'TP-Link', 'fc1c5b': 'TP-Link',
  // Sonoff / Itead
  '5ccca5': 'ITEAD', '5409bc': 'ITEAD', 'a4d1d8': 'ITEAD', '00124b': 'ITEAD',
  // Arduino / generic
  '90a2da': 'Arduino',
  // Misc homelab
  '0002b3': 'Lexmark', '0003ba': 'Epson', '00aa00': 'Oki', '000bdb': 'D-Link',
  '1cabb7': 'D-Link', '28c2dd': 'D-Link', '5ce0c5': 'D-Link', 'f0dbf2': 'D-Link',
  '0015e1': 'ASUS', '1cc04f': 'ASUS', '2c56cf': 'ASUS', '54a050': 'ASUS',
  '904ce5': 'ASUS', 'ac9e17': 'ASUS', 'b0a737': 'ASUS', 'd8c046': 'ASUS',
  'f4f1e1': 'ASUS', '0001f3': 'Mitsubishi', '0002cf': 'Mitsubishi',
  '0050da': 'LGE', '00095b': 'LG', '00132f': 'LG', '001c64': 'LG',
  '3c8cf1': 'LG', '6c2e8a': 'LG', 'a4b32c': 'LG', 'c4e4b3': 'LG',
  '0002c2': 'Sony', '000fea': 'Sony', '0014e6': 'Sony', '0016d3': 'Sony',
  '0024b1': 'Sony', '047fcd': 'Sony', '080045': 'Sony', '10b1f8': 'Sony',
  '20d6a4': 'Sony', '2cd4d9': 'Sony', '54f8f7': 'Sony', '7cd1c3': 'Sony',
  'b04e16': 'Sony', 'e8a38a': 'Sony', 'f4a9f9': 'Sony', '0012aa': 'Acer',
  '0011d9': 'Acer', '04889b': 'Acer', '1c6f65': 'Acer', '5cf9dd': 'Acer',
  '0008a3': 'Acer',
  // Mikrotik
  '4c5e0c': 'MikroTik', '2c1d5b': 'MikroTik', '3c8319': 'MikroTik', '48df37': 'MikroTik',
  '648667': 'MikroTik', 'a0f437': 'MikroTik', 'd4ca6d': 'MikroTik', 'e4d8f8': 'MikroTik',
  // Zyxel
  // Zyxel
  '0004ed': 'Zyxel', '0019cb': 'Zyxel', '0cc039': 'Zyxel', '18d6c7': 'Zyxel',
  '2ca3d8': 'Zyxel', '5c7d5e': 'Zyxel', 'a4c3f0': 'Zyxel', 'ec7f8b': 'Zyxel',
  // Aruba / HPE networking
  '00cbcb': 'Aruba', '02c08a': 'Aruba', '0837f1': 'Aruba',
  '0c8a7f': 'Aruba', 'e4c722': 'Aruba', '6c5ab0': 'Aruba', 'd4d748': 'Aruba',
};

/** Normalize a MAC (any format) to lowercase colon-less 12 hex chars. */
export function normalizeMac(mac: string): string | null {
  const cleaned = mac.toLowerCase().replace(/[^a-f0-9]/g, '');
  if (!/^[a-f0-9]{12}$/.test(cleaned)) return null;
  return cleaned;
}

/** Look up the vendor for a MAC address. */
export function lookupVendor(mac: string): string {
  const normalized = normalizeMac(mac);
  if (!normalized) return '';
  return OUI[normalized.slice(0, 6)] ?? 'Unknown';
}
