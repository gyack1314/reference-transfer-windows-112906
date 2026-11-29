# 港区温漂基准器的预约移交与测点复用

合成漂移单位。经过给定 transport 时间后才可 accept。uncertainty 随 dwell 每 tick 加。sample 不是必然有效校准，必须同一窗口及许可方向。 R 的 dwell 是自首次接收起的累计暴露时间，本例运输也计入。Q 本地以自身稳定窗口及其固定误差解释。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
