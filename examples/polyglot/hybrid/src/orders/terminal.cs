using System.Runtime.InteropServices;

public static class Terminal
{
    [DllImport("libwarehouse.so", EntryPoint = "Reserve", ExactSpelling = true,
        CallingConvention = CallingConvention.Cdecl)]
    private static extern int Submit(int sku, int qty);

    /// 门店收银台与网店共用库存中心的预留入口。
    public static bool Place(int sku, int qty)
    {
        return Submit(sku, qty) == 1;
    }
}
