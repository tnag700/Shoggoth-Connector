using System.IO;
using ShoggothConnector;

internal static class EfficiencyTests
{
    internal static void Run()
    {
        var board=new EfficiencyBoard(72,"user",[
            new(1,"host",5600,0,5600), new(2,"user",150,5750,-5600)
        ],2,false);
        var rows=board.ValidatedRows();
        if (rows[0].IsMe || !rows[1].IsMe || !rows[1].BalanceText.StartsWith("−") || !rows[0].BalanceText.StartsWith("+"))
            throw new Exception("Рейтинг не выделил участника или знак баланса");
        var bad=board with {Rows=[rows[0] with {Balance=0}]};
        try
        {
            bad.ValidatedRows();
            throw new Exception("Рейтинг принял некорректный баланс");
        }
        catch (InvalidDataException) { }
    }
}
