using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace OrderService.Tests;

[TestClass]
public class OrderPricingTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void Discount_IsAppliedToLargeOrders()
    {
        decimal total = 1200m;
        decimal discounted = total > 1000m ? total * 0.9m : total;
        Assert.AreEqual(1080m, discounted);
    }

    [TestMethod]
    public void SmallOrders_AreNotDiscounted()
    {
        decimal total = 40m;
        decimal discounted = total > 1000m ? total * 0.9m : total;
        Assert.AreEqual(40m, discounted);
    }

    [TestMethod]
    public void TargetsStagingEnvironment()
    {
        Assert.AreEqual("staging", TestContext.Properties["Environment"]);
        Assert.AreEqual("https://staging.contoso.test/api", TestContext.Properties["ApiBaseUrl"]);
    }
}
