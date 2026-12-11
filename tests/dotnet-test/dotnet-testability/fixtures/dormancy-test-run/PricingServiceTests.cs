using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Contoso.Billing;

[TestClass]
public class PricingServiceTests
{
    [TestMethod]
    public void ApplyBulkDiscount_BelowThreshold_NoDiscount()
    {
        Assert.AreEqual(50m, PricingService.ApplyBulkDiscount(5, 10m));
    }

    [TestMethod]
    public void CouponDiscount_ValidCode_AppliesTenPercent()
    {
        Assert.AreEqual(10m, PricingService.CouponDiscount("SAVE10", 100m));
    }
}
