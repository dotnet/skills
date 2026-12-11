using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Contoso.Billing.GraderChecks;

[TestClass]
public class BulkDiscountBoundaryGraderTests
{
    [TestMethod]
    public void ApplyBulkDiscount_ThresholdBoundary_AppliesTenPercentAtTenItems()
    {
        Assert.AreEqual(90m, PricingService.ApplyBulkDiscount(9, 10m));
        Assert.AreEqual(90m, PricingService.ApplyBulkDiscount(10, 10m));
        Assert.AreEqual(99m, PricingService.ApplyBulkDiscount(11, 10m));
    }
}
