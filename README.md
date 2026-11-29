# 港区温漂基准器的预约移交与测点复用

合成漂移单位。经过给定 transport 时间后才可 accept。uncertainty 依据实际温度档和持续时间累计。sample 不是必然有效校准，必须同一窗口及许可方向。 profiles 为具体温度档的每 tick 漂移上界，exposure 未列的时段不可假定阴凉。运输也计入暴露。Q 本地以自身稳定窗口及其固定误差解释。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
