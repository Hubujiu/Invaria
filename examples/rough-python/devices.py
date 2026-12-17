"""现场按配置注入打印机。两台设备都有同名方法。"""


class Thermal:
    def send(self, label):
        return "PAPER"


class Archive:
    def send(self, label):
        return "PDF"


def print_label(device, label):
    return device.send(label)
