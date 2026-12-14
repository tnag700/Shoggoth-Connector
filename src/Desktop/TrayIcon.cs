using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

namespace ShoggothConnector;

internal static class TrayIcon
{
    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(nint handle);

    internal static Icon Create()
    {
        using var image=new Bitmap(32,32);
        using var g=Graphics.FromImage(image);
        g.SmoothingMode=SmoothingMode.AntiAlias;
        using var bg=new SolidBrush(Color.FromArgb(8,118,101));
        g.FillEllipse(bg,0,0,32,32);
        using var pen=new Pen(Color.White,2.4f){LineJoin=LineJoin.Round};
        g.DrawPolygon(pen,new Point[]{new(6,13),new(16,7),new(26,13),new(16,19)});
        g.DrawLines(pen,new Point[]{new(6,18),new(16,24),new(26,18)});
        nint handle=image.GetHicon();
        try {return (Icon)Icon.FromHandle(handle).Clone();}
        finally {DestroyIcon(handle);}
    }
}
