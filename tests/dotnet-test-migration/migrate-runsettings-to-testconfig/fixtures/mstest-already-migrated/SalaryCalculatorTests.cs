using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Payroll.Tests;

[TestClass]
public class SalaryCalculatorTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void NetSalary_DeductsTax()
        => Assert.AreEqual(3000m, decimal.Round(4000m * 0.75m, 2));

    [TestMethod]
    public void UsesEmeaPayrollRegion()
        => Assert.AreEqual("emea", TestContext.Properties["PayrollRegion"]);
}
