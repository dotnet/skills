using ManualClock;

var reader = new TimestampReader();
var before = reader.ReadPair();
Thread.Sleep(TimeSpan.FromMilliseconds(100));
var after = reader.ReadPair();
Console.WriteLine($"{before.First:O} / {before.Second:O}");
Console.WriteLine($"{after.First:O} / {after.Second:O}");
