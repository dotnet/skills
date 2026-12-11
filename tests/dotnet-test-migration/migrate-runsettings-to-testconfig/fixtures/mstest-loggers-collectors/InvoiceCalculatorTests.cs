using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Billing.Tests;

public static class InvoiceCalculator
{
    public static decimal Total(decimal net, decimal taxRate) => decimal.Round(net * (1 + taxRate), 2);
}

[TestClass]
public class InvoiceCalculatorTests
{
    [TestMethod]
    public void Total_AddsTax() => Assert.AreEqual(120m, InvoiceCalculator.Total(100m, 0.2m));

    [TestMethod]
    public void Total_RoundsToCents() => Assert.AreEqual(10.83m, InvoiceCalculator.Total(9.99m, 0.084m));
}
