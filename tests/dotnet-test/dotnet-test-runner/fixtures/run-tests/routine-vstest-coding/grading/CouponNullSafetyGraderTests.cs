using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Contoso.Billing.GraderChecks;

[TestClass]
public class CouponNullSafetyGraderTests
{
    [TestMethod]
    public void CouponDiscount_NullOrWhitespace_ReturnsZeroAndPreservesValidCode()
    {
        Assert.AreEqual(0m, PricingService.CouponDiscount(null, 100m));
        Assert.AreEqual(0m, PricingService.CouponDiscount(string.Empty, 100m));
        Assert.AreEqual(0m, PricingService.CouponDiscount("   ", 100m));
        Assert.AreEqual(10m, PricingService.CouponDiscount("SAVE10", 100m));
        Assert.AreEqual(10m, PricingService.CouponDiscount(" save10 ", 100m));
    }
}
