import { writeFileSync } from 'node:fs'
const size = 16
const pixels = size * size * 4
const mask = size * 4
const icon = Buffer.alloc(22 + 40 + pixels + mask)
icon.writeUInt16LE(1, 2)
icon.writeUInt16LE(1, 4)
icon[6] = icon[7] = size
icon.writeUInt16LE(1, 10)
icon.writeUInt16LE(32, 12)
icon.writeUInt32LE(icon.length - 22, 14)
icon.writeUInt32LE(22, 18)
icon.writeUInt32LE(40, 22)
icon.writeInt32LE(size, 26)
icon.writeInt32LE(size * 2, 30)
icon.writeUInt16LE(1, 34)
icon.writeUInt16LE(32, 36)
icon.fill(255, 62, 62 + pixels)
writeFileSync(process.argv[2], icon, {flag: 'wx'})
