using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Contoso.Billing;

[TestClass]
public class BulkDiscountRegressionTests
{
    [TestMethod]
    public void ApplyBulkDiscount_AtThreshold_AppliesTenPercentDiscount()
    {
        Assert.AreEqual(90m, PricingService.ApplyBulkDiscount(10, 10m));
    }
}
