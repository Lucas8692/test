### Uni-App 微信小程序 BLE 工具类使用说明

> 文件位置：`utils/ble.js`

- **安装/集成**：将 `utils/ble.js` 拷贝到项目中并通过 `import UniBle from '@/utils/ble'` 引入。
- **平台要求**：仅支持 MP-WEIXIN。请在真机上调试（模拟器不支持 BLE）。

### 快速开始

1) 初始化与扫描
- **打开蓝牙适配器**：`await ble.initAdapter()`
- **开始扫描**：`await ble.startScan({ services: [] }, (device) => { ... })`
- 设备对象字段：`deviceId`、`name`、`RSSI`、`advertisData` 等。

2) 连接与发现服务
- **停止扫描**：`await ble.stopScan()`（可选）
- **连接设备**：`await ble.connect(deviceId)`
- **发现服务与特征**：
  - `await ble.discoverGATT()` 会自动选择可用的 notify/write/read 特征并缓存。
  - 你也可以在构造器里通过 `serviceId`、`notifyCharacteristicId`、`writeCharacteristicId`、`readCharacteristicId` 指定。

3) 数据通信
- **启用通知**：`await ble.enableNotify()`，随后通过 `ble.onNotify((evt) => { ... })` 监听数据。
- **写入数据**：`await ble.write(payload)`，支持 `ArrayBuffer`、`TypedArray`、`string`（自动 UTF-8）。内部按 `mtuSize=20` 分片写入。
- **读取一次**：`const buf = await ble.read()`，返回 `ArrayBuffer`（内部等待 `onBLECharacteristicValueChange` 的一次回调）。

4) 清理与销毁
- **断开**：`await ble.disconnect()`
- **销毁**：`await ble.destroy()`（会停止扫描、断开连接、关闭适配器监听）

### 事件列表
- **deviceFound**: 扫描到新设备回调
- **connected**: 连接成功 `{ deviceId }`
- **disconnected**: 连接断开 `{ deviceId }`
- **notify**: 收到通知/读取返回 `{ deviceId, serviceId, characteristicId, value(ArrayBuffer) }`

### 典型页面用法示例

```js
import UniBle from '@/utils/ble'

const ble = new UniBle({ debug: true })

onLoad(async () => {
  await ble.initAdapter()
  await ble.startScan({}, (d) => {
    // 根据名称/广播数据过滤设备
    if (d.name && d.name.includes('MyBLE')) {
      uni.showToast({ title: '找到设备', icon: 'none' })
    }
  })
})

onUnload(async () => {
  await ble.destroy()
})

async function connectAndUse(deviceId) {
  await ble.stopScan()
  await ble.connect(deviceId)
  await ble.discoverGATT()
  await ble.enableNotify()

  ble.onNotify(({ value }) => {
    // 处理数据 value(ArrayBuffer)
  })

  await ble.write('hello')
  const buf = await ble.read()
  console.log('read len', new Uint8Array(buf).length)
}
```

### 常见问题
- **iOS/Android 差异**：部分设备需先启用 `notify` 才能 `read` 返回数据。
- **权限**：Android 需定位权限与蓝牙权限；iOS 需在 `manifest.json` 配置使用说明。
- **稳定性**：对写入做了 20 字节分片和轻微延时；可通过构造参数 `mtuSize`/`debug` 调整。