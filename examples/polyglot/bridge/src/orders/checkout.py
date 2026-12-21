import ctypes as ffi

library = ffi.CDLL("./libwarehouse.so")
reserve = library.Reserve
reserve.argtypes = (ffi.c_int32, ffi.c_int32)
reserve.restype = ffi.c_int32


def Checkout(sku, qty):
    """下单时申请预留。"""
    return reserve(sku, qty) == 1
